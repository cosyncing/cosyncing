// F09 — Settings and appearance, through the real App.
//
// Journeys, each one launch with several assertions along the way:
//   1. appearance: theme, mode, text size, density and language apply to the
//      running app, survive a relaunch, and a malformed stored value falls back
//      on its own.
//   2. device preferences: debug views, tool display, session visibility and
//      conversation display survive a relaunch; one changed before the store
//      has loaded is kept next to the hydrated ones.
//   3. language: the system language is followed, an unshipped one gets
//      English.
//   4. agents: the runtime policy, the restart table, quota, owner and paired
//      peer, and a broker switch with calls in flight.
//   5. platform toggles: keep running when closed, stay connected on Android.
import 'dart:async';
import 'dart:io';
import 'dart:ui' show DisplayFeature, DisplayFeatureState, DisplayFeatureType;

import 'package:broker_client_flutter/broker_client_flutter.dart';
import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/app/router/app_routes.dart';
import 'package:cosyncing_client/src/design/app_palette.dart';
import 'package:cosyncing_client/src/design/ui_scale.dart';
import 'package:cosyncing_client/src/features/sessions/archive/conversation_archive.dart';
import 'package:cosyncing_client/src/features/sessions/sessions.dart';
import 'package:cosyncing_client/src/features/settings/controller/locale_controller.dart';
import 'package:cosyncing_client/src/features/settings/data/conversation_display_store.dart';
import 'package:cosyncing_client/src/features/settings/view/quota_liquid_gauge.dart';
import 'package:cosyncing_client/src/features/storage/data/device_file_registry.dart';
import 'package:cosyncing_client/src/features/storage/data/device_storage_providers.dart';
import 'package:cosyncing_client/src/features/storage/data/device_storage_service.dart';
import 'package:cosyncing_client/src/features/storage/data/local_storage_file_backend.dart';
import 'package:cosyncing_client/src/features/storage/data/managed_file_access.dart';
import 'package:cosyncing_client/src/platform/storage/local_storage_file_backend_io.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import '../support/feature/app_driver.dart';
import '../support/feature/cosyncing_app.dart';
import '../support/feature/fake_broker.dart';
import '../support/feature/roster_driver.dart';
import '../support/feature/session_driver.dart';
import '../support/feature/settings_driver.dart';
import '../support/feature/settings_wire.dart';
import '../support/feature/storage_files.dart';
import '../support/feature/storage_wire.dart';
import '../support/notification_test_support.dart';

final AppLocalizations en = lookupAppLocalizations(const Locale('en'));
final AppLocalizations ja = lookupAppLocalizations(const Locale('ja'));
final AppLocalizations zh = lookupAppLocalizations(const Locale('zh'));

Future<FakeBroker> studioSeeded(FeatureContext f) async {
  final studio = f.network.add('http://studio.test:7734');
  await f.storage.seedServer(studio);
  return studio;
}

void main() {
  featureTest(
    'native cleanup preserves outside files and recovers an interrupted '
    'selection without deleting on restart',
    (f) async {
      final root = Directory.systemTemp.createTempSync('cosy-device-storage-');
      addTearDown(() => root.deleteSync(recursive: true));
      final cache = Directory('${root.path}/cache')..createSync();
      final owned = File('${cache.path}/owned.txt')..writeAsStringSync('owned');
      final outside = File('${root.path}/export.txt')
        ..writeAsStringSync('export');
      final registry = DeviceFileRegistry(f.storage.database);
      final ioZone = (await f.tester.runAsync(() async => Zone.current))!;
      final files = NativeStorageFiles(
        NativeLocalStorageFileBackend(
          root: () async => cache.path,
          previewRoot: '${root.path}/previews',
        ),
        ioZone,
      );
      Future<void> finishNativeWork(bool Function() done) async {
        for (var turn = 0; turn < 100; turn++) {
          if (done()) return;
          // Await the actual OS completion, then deliver its result through
          // the widget clock. Empty fake-clock pumps cannot drain native I/O.
          await f.tester.runAsync(() async => files.pending);
          await f.tester.pump();
        }
        fail('Native storage did not finish its bounded fixture operations');
      }

      await registry.register(
        location: owned.path,
        label: 'Owned file',
        completedAt: f.now(),
      );
      await registry.register(
        location: outside.path,
        label: 'Outside file',
        completedAt: f.now(),
      );
      if (!Platform.isWindows) {
        final link = Link('${cache.path}/linked.txt')..createSync(outside.path);
        await registry.register(
          location: link.path,
          label: 'Linked file',
          completedAt: f.now(),
        );
      }
      var app = await f.launch(
        initialLocation: storageSettingsRoute,
        overrides: [localStorageFileBackendProvider.overrideWithValue(files)],
      );
      await finishNativeWork(
        () => find.text(en.storageLoading).evaluate().isEmpty,
      );
      await app.tapKey('storage-review-files');
      await app.tapKey('storage-select-all');
      await app.waitFor(find.text(en.storageSelection(1)));
      await app.tapKey('storage-remove-selected');
      await app.waitFor(find.byKey(const Key('storage-remove-confirm')));
      // Simulate a stop immediately after durable admission. No real worker
      // is running; restart must retain this finite manifest for fresh review.
      final plan = await f.storage.database
          .customSelect(
            "SELECT id FROM device_storage_plans WHERE state='pending'",
          )
          .getSingle();
      await f.storage.database.customStatement(
        "UPDATE device_storage_plans SET state='running',lease_until=0 "
        'WHERE id=?',
        [plan.read<String>('id')],
      );
      app = await f.restart(initialLocation: storageSettingsRoute);
      await finishNativeWork(
        () => find.text(en.storageLoading).evaluate().isEmpty,
      );
      expect(owned.existsSync(), isTrue);
      expect(outside.readAsStringSync(), 'export');
      final interrupted = app.container
          .read(deviceStorageServiceProvider)
          .result!;
      expect(interrupted.failed, 1);
      expect(interrupted.bytes, isNull);
      await app.tap(find.widgetWithText(TextButton, en.storageRetryFailed));
      await app.waitFor(find.text(en.storageSelection(1)));
      await app.tapKey('storage-remove-selected');
      await app.tapKey('storage-remove-confirm');
      await finishNativeWork(() => !owned.existsSync());
      await app.waitFor(find.byKey(const Key('storage-review-files')));
      expect(owned.existsSync(), isFalse);
      expect(outside.readAsStringSync(), 'export');
      if (!Platform.isWindows) {
        expect(Link('${cache.path}/linked.txt').existsSync(), isTrue);
      }
      expect(f.tester.takeException(), isNull);
    },
  );

  featureTest(
    'server storage stays pinned and reconciles a lost acceptance after '
    'relaunch',
    (f) async {
      final studio = await studioSeeded(f);
      final tower = f.network.add('http://tower.test:7734');
      await f.storage.seedServer(tower, displayName: 'Tower', active: false);
      final desk = StorageDesk(studio)..failFirstJob = true;
      final lifecycle = ControllableLifecycleMonitor();
      addTearDown(lifecycle.dispose);
      var app = await f.launch(
        initialLocation: storageSettingsRoute,
        overrides: [
          sessionNotificationLifecycleMonitorProvider.overrideWithValue(
            lifecycle,
          ),
        ],
      );
      await app.tap(find.text(en.storageServer).first);
      await app.waitFor(find.widgetWithText(TextButton, en.storageStoredFiles));
      await app.switchServer(tower.baseUri.toString());
      expect(tower.requestsTo('/api/storage/scans'), isEmpty);
      await app.tap(find.widgetWithText(TextButton, en.storageStoredFiles));
      await app.tapKey('storage-select-all');
      await app.tapKey('storage-remove-selected');
      expect(find.textContaining(studio.baseUri.host), findsWidgets);
      studio.loseNextAnswer('POST', '/api/storage/cleanup-jobs');
      await app.tapKey('storage-remove-confirm');
      await app.waitFor(find.text(en.storageCheckingResult));
      expect(desk.jobs, hasLength(1));
      expect(desk.plans, 1);
      expect(tower.requestsTo('/api/storage/cleanup-jobs'), isEmpty);
      app = await f.restart(initialLocation: storageSettingsRoute);
      await app.tap(find.text(en.storageServer).first);
      await app.tapKey('storage-server-picker');
      await app.tap(find.text(studio.baseUri.host).last);
      await app.waitFor(find.widgetWithText(TextButton, en.storageStoredFiles));
      await app.waitForAbsent(find.text(en.storageLoading));
      final attempts = studio.requestsTo('/api/storage/cleanup-jobs');
      expect(attempts, hasLength(2));
      expect(attempts.first.body, attempts.last.body);
      expect(desk.jobs, hasLength(1));
      expect(desk.plans, 1);
      expect(f.tester.takeException(), isNull);
      await app.tap(find.text(en.storageRetryFailed));
      await app.waitFor(find.text('Report.txt'));
      final reviews = studio.requestsTo('/api/storage/items');
      expect(reviews.last.uri.queryParameters['failedJob'], 'job-1');
      await app.tapKey('storage-remove-selected');
      final completing = studio.hold('POST', '/api/storage/cleanup-jobs');
      await app.tapKey('storage-remove-confirm');
      await app.pumpUntil(
        () => completing.pending == 1,
        reason: 'accepted cleanup awaiting its response',
      );
      final scansBeforeBackground = studio
          .requestsTo('/api/storage/scans')
          .length;
      lifecycle.emit(BrokerAppLifecycleState.paused);
      completing.release();
      await app.pumpUntil(
        () => desk.jobs.length == 2,
        reason: 'accepted cleanup completes',
      );
      await app.waitFor(find.widgetWithText(TextButton, en.storageStoredFiles));
      expect(
        studio.requestsTo('/api/storage/scans'),
        hasLength(scansBeforeBackground),
        reason: 'Cleanup completion must not start a hidden inventory scan',
      );
      lifecycle.emit(BrokerAppLifecycleState.resumed);
      expect(desk.jobs, hasLength(2));
      final retry =
          studio.requestsTo('/api/storage/cleanup-plans').last.body! as Map;
      expect(retry['selectAll'], isTrue);
      expect(retry['filter'], containsPair('failedJob', 'job-1'));
    },
  );

  featureTest(
    'device storage reviews a finite selection across pages and preserves '
    'newly protected copies',
    (f) async {
      final studio = await studioSeeded(f);
      final saved = (await f.storage.profiles.getAll()).single;
      final files = StorageFiles();
      final lifecycle = ControllableLifecycleMonitor();
      addTearDown(lifecycle.dispose);
      final registry = DeviceFileRegistry(f.storage.database);
      for (var index = 0; index < 102; index++) {
        final path = '/app-cache/file-$index';
        files.entries[path] = LocalFileObservation(
          size: 20,
          version: 'version-$index',
        );
        await registry.register(
          location: path,
          label: 'Report $index.txt',
          completedAt: f.now().subtract(Duration(days: 8, milliseconds: index)),
          source: index == 0 ? RosterSource.ofProfile(saved).storageKey : null,
          session: index == 0 ? 'opaque-storage-session' : null,
        );
      }
      files.entries['/downloads/external-export'] = const LocalFileObservation(
        size: 900,
        version: 'external',
      );
      final releaseOpen = ManagedFileAccess.shared.acquire('/app-cache/file-0');
      addTearDown(releaseOpen);
      final app = await f.launch(
        initialLocation: generalSettingsRoute,
        overrides: [
          sessionNotificationLifecycleMonitorProvider.overrideWithValue(
            lifecycle,
          ),
          deviceStorageServiceProvider.overrideWith((ref) {
            final service = DeviceStorageService(
              database: f.storage.database,
              registry: registry,
              files: files,
              cache: ref.read(sessionCacheManagementProvider),
              now: f.now,
            );
            ref.onDispose(service.dispose);
            return service;
          }),
        ],
      );
      expect(files.inspections, 0);
      await app.tapKey('settings-storage');
      await app.waitForAbsent(find.text(en.storageLoading));
      expect(find.textContaining('102 files'), findsOneWidget);
      expect(
        find.textContaining(RegExp(r' · \d+ snapshots? · ')),
        findsOneWidget,
      );
      expect(find.textContaining(' managed · '), findsOneWidget);
      expect(
        find.textContaining(en.storagePartial),
        findsNothing,
        reason:
            'The complete local database includes route and cleanup metadata',
      );
      await app.tapKey('storage-review-files');
      await app.waitFor(find.byKey(const Key('storage-select-all')));
      expect(find.textContaining('opaque-storage-session'), findsNothing);
      await app.reveal(find.text('Report 0.txt'));
      final ownerRow = find.ancestor(
        of: find.text('Report 0.txt'),
        matching: find.byType(CheckboxListTile),
      );
      expect(
        find.descendant(
          of: ownerRow,
          matching: find.textContaining(saved.displayName),
        ),
        findsOneWidget,
      );
      await f.tester.longPress(find.text('Report 0.txt'));
      await app.waitFor(find.byKey(const Key('contextual-details-text')));
      expect(
        f.tester
            .widget<SelectableText>(
              find.byKey(const Key('contextual-details-text')),
            )
            .data,
        contains('opaque-storage-session'),
      );
      await app.tapKey('contextual-details-close');
      await app.tapKey('storage-select-all');
      await app.waitFor(find.text(en.storageSelection(101)));
      await app.tap(find.widgetWithText(TextButton, en.storageNext));
      expect(find.text(en.storageSelection(101)), findsOneWidget);
      // A new copy arriving after review cannot enter Select all, even on
      // page 2.
      files.entries['/app-cache/late'] = const LocalFileObservation(
        size: 30,
        version: 'late',
      );
      await registry.register(
        location: '/app-cache/late',
        label: 'Late report',
        completedAt: f.now(),
      );
      final releaseNew = ManagedFileAccess.shared.acquire('/app-cache/file-1');
      addTearDown(releaseNew);
      await app.tapKey('storage-remove-selected');
      await app.tapKey('storage-remove-confirm');
      await app.waitFor(find.byKey(const Key('storage-review-files')));
      expect(files.entries.keys.toSet(), {
        '/app-cache/file-0',
        '/app-cache/file-1',
        '/app-cache/late',
        '/downloads/external-export',
      });
      releaseOpen();
      releaseNew();
      await app.tap(find.widgetWithText(TextButton, en.refresh));
      await app.waitForAbsent(find.text(en.storageLoading));
      await app.tapKey('storage-review-files');
      await app.tapKey('storage-select-all');
      await app.waitFor(find.text(en.storageSelection(3)));
      await app.tapKey('storage-remove-selected');
      // Only failures are offered for retry. A changed file and an already
      // absent
      // copy are separate outcomes, and missing bytes are never called
      // reclaimed.
      files.refused.add('/app-cache/file-0');
      files.entries['/app-cache/file-1'] = const LocalFileObservation(
        size: 40,
        version: 'changed',
      );
      files.entries.remove('/app-cache/late');
      await app.tapKey('storage-remove-confirm');
      await app.waitFor(find.byKey(const Key('storage-review-files')));
      final result = app.container.read(deviceStorageServiceProvider).result!;
      expect(
        (result.failed, result.skipped, result.missing, result.bytes),
        (1, 1, 1, 0),
      );
      files.refused.clear();
      await app.tap(find.widgetWithText(TextButton, en.storageRetryFailed));
      await app.waitFor(find.text(en.storageSelection(1)));
      await app.tapKey('storage-remove-selected');
      int? inspectionsAtUnlink;
      files.beforeRemove = () {
        inspectionsAtUnlink = files.inspections;
        lifecycle.emit(BrokerAppLifecycleState.paused);
      };
      await app.tapKey('storage-remove-confirm');
      await app.waitFor(find.byKey(const Key('storage-review-files')));
      expect(inspectionsAtUnlink, isNotNull);
      expect(
        files.inspections,
        inspectionsAtUnlink,
        reason: 'Accepted local cleanup must finish without a hidden rescan',
      );
      files.beforeRemove = null;
      lifecycle.emit(BrokerAppLifecycleState.resumed);
      expect(files.entries.keys.toSet(), {
        '/app-cache/file-1',
        '/downloads/external-export',
      });
      files.unavailable.add('/app-cache/file-1');
      await app.tap(find.widgetWithText(TextButton, en.refresh));
      await app.waitForAbsent(find.text(en.storageLoading));
      expect(find.textContaining('Measured subtotal:'), findsOneWidget);
      expect(
        find.text(
          en.storageUsage(en.storageUnavailable, 1, en.storageUnavailable),
        ),
        findsOneWidget,
      );
      expect(
        (await f.storage.profiles.getAll()).single.baseUri,
        studio.baseUri,
      );
      expect(f.tester.takeException(), isNull);
    },
  );

  featureTest(
    'General opens Storage and offline cache cleanup requires confirmation',
    (f) async {
      final transcripts = DriftSessionTranscriptRepository(f.storage.database);
      const cachedSession = SessionDetailKey(
        tool: 'codex',
        sessionId: 'offline',
      );
      const source = 'offline-profile@https://offline.example';
      await transcripts.upsert(
        SessionTranscriptSnapshot(
          brokerProfileId: source,
          sessionKey: cachedSession,
          messages: [
            AgentMessage.fromJson(const {
              'type': 'model-output',
              'text': 'cached offline',
            }),
          ],
          hasEarlier: false,
          updatedAt: f.now(),
        ),
      );
      final archive = f.storage.conversations;
      Future<void> saveWhole() => archive.start(
        source,
        cachedSession,
        const SavedPart(rows: [], end: 'b1'),
        title: 'Fix login',
        usedAt: 1,
      );
      await saveWhole();
      final app = await f.launch(
        initialLocation: generalSettingsRoute,
        viewport: FeatureViewport.phone,
      );
      await app.tapKey('settings-storage');
      await app.waitFor(find.textContaining(' · 1 conversation'));
      await app.tapKey('saved-conversations-clear');
      await app.waitFor(find.text(en.savedConversationsCleared));
      expect((await archive.measure()).count, 0);
      await saveWhole();
      await app.reveal(find.text(en.storageDataDescription));
      expect(find.text(en.storageDataDescription), findsOneWidget);
      await app.tapKey('storage-clear-cache');
      await app.waitFor(find.text(en.sessionClearAllCacheConfirmTitle));
      await app.dismissModal();
      expect(
        await transcripts.load(
          sessionKey: cachedSession,
          brokerProfileId: source,
        ),
        isNotNull,
      );
      await app.tapKey('storage-clear-cache');
      await app.waitFor(find.byKey(const Key('storage-clear-cache-confirm')));
      await app.tapKey('storage-clear-cache-confirm');
      await app.waitFor(find.text(en.sessionAllCacheCleared));
      expect((await archive.measure()).count, 0);
      expect(
        await transcripts.load(
          sessionKey: cachedSession,
          brokerProfileId: source,
        ),
        isNull,
      );
      await app.reveal(find.text(en.storageDataDescription));
      expect(find.text(en.storageDataDescription), findsOneWidget);
    },
  );

  group('appearance', () {
    featureTest('a restyled app stays restyled after a relaunch', (f) async {
      await studioSeeded(f);
      var app = await f.launch(
        viewport: FeatureViewport.phone,
        initialLocation: settingsRoute,
      );

      // The hub lists every category and carries no controls of its own.
      for (final (key, title) in [
        ('display', en.settingsCategoryDisplayTitle),
        ('notifications', en.settingsCategoryNotificationsTitle),
        ('broker', en.settingsCategoryBrokerTitle),
        ('agents', en.settingsEnhancementAgentsQuota),
        ('usage', en.usageHubTileTitle),
        ('general', en.settingsCategoryGeneralTitle),
      ]) {
        expect(
          find.descendant(
            of: find.byKey(Key('settings-category-$key')),
            matching: find.text(title),
          ),
          findsOneWidget,
          reason: key,
        );
      }
      for (final moved in [
        'appearance-theme-mode',
        'settings-managed-runtimes',
        'settings-broker-token-field',
        'settings-local-session-notifications',
      ]) {
        expect(find.byKey(Key(moved)), findsNothing, reason: moved);
      }

      // The search finds a setting by any of its words and opens its page
      // where the setting is, far down or not.
      final search = find.byKey(const Key('settings-search'));
      await app.enterText(search, 'purple giraffe');
      expect(find.text(en.settingsSearchEmpty), findsOneWidget);
      await app.enterText(search, 'logo mark');
      expect(find.byKey(const Key('settings-category-display')), findsNothing);
      await app.tapKey('settings-found-${en.settingsEnhancementIndicators}');
      expect(
        find.byKey(const Key('state-mark-working')).hitTestable(),
        findsOneWidget,
      );
      await app.tester.pageBack();
      await app.settle();
      await app.tap(find.byTooltip(en.clearSearch));

      // Out of the box: light, the OS text size, default
      // density.
      await app.openCategory('display');
      const defaults = kAppPalette;
      expect(app.tokens.canvas, defaults.light.canvas);
      expect(app.theme.brightness, Brightness.light);
      expect(app.textScale, 1);

      // At phone width only the value control activates the picker.
      final density = find.byKey(const Key('appearance-density'));
      await app.reveal(density);
      expect(
        app.tester
            .getRect(density)
            .overlaps(app.tester.getRect(find.text(en.densityLabel))),
        isFalse,
      );

      // The popup stays aligned to the value control and dismisses without
      // changing the value. Keyboard choice commits only when activated.
      await app.tapKey('appearance-theme-mode');
      final popup = find.byKey(const Key('adaptive-picker-popup'));
      final trigger = find.byKey(const Key('appearance-theme-mode'));
      expect(
        app.tester.getSize(popup).width,
        closeTo(app.tester.getSize(trigger).width, 1),
      );
      expect(
        app.tester.getRect(popup).right,
        closeTo(app.tester.getRect(trigger).right, 1),
      );
      await app.tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await app.settle();
      expect(popup, findsNothing);
      expect(app.theme.brightness, Brightness.light);

      await app.pick('appearance-theme-mode', en.themeModeDark);
      await app.pick('appearance-text-scale', en.textSizeLarge);
      await app.pick('appearance-density', en.densitySpacious);

      // The running app is re-themed, not just the setting stored.
      expect(app.tokens.canvas, defaults.dark.canvas);
      expect(app.theme.brightness, Brightness.dark);
      expect(app.textScale, UiTextScale.large.factor);
      expect(app.theme.visualDensity, UiDensity.spacious.visualDensity);
      expect(app.tester.takeException(), isNull);

      // Language applies to every screen it reaches.
      await app.pick('appearance-language', ja.languageJapanese);
      expect(app.locale, const Locale('ja'));
      expect(find.text(ja.settingsCategoryDisplayTitle), findsWidgets);
      expect(find.text(ja.appearanceTitle), findsWidgets);

      // A relaunch over the same device storage: every choice is still there.
      app = await f.restart(initialLocation: displaySettingsRoute);
      expect(app.tokens.canvas, defaults.dark.canvas);
      expect(app.theme.brightness, Brightness.dark);
      expect(app.textScale, UiTextScale.large.factor);
      expect(app.theme.visualDensity, UiDensity.spacious.visualDensity);
      expect(app.locale, const Locale('ja'));
      expect(app.selected('appearance-theme-mode'), ja.themeModeDark);

      // Stored values that no build writes fall back on their own: the unknown
      // density, a garbled text size; the language and mode stay.
      await f.storage.preferences.setDensity('cramped');
      await f.storage.preferences.setTextScale('gigantic');
      app = await f.restart(initialLocation: displaySettingsRoute);
      expect(app.tokens.canvas, defaults.dark.canvas);
      expect(app.theme.brightness, Brightness.dark);
      expect(app.textScale, 1);
      expect(app.theme.visualDensity, UiDensity.comfortable.visualDensity);
      expect(app.locale, const Locale('ja'));

      // "System default" follows the device: its first language the app ships,
      // and English, not an error, when it ships none of them.
      final device = app.tester.platformDispatcher;
      addTearDown(device.clearLocalesTestValue);
      await app.pick('appearance-language', ja.languageSystem);
      device.localesTestValue = const [
        Locale('fr'),
        Locale('ko'),
        Locale('es'),
      ];
      await app.settle();
      expect(app.locale.languageCode, 'ko');
      device.localesTestValue = const [Locale('fr'), Locale('de')];
      await app.settle();
      expect(app.locale.languageCode, 'en');
      expect(find.text(en.settingsCategoryDisplayTitle), findsWidgets);
      // A chosen language wins over the device's.
      await app.pick('appearance-language', en.languageSpanish);
      expect(app.locale.languageCode, 'es');
    });

    for (final viewport in [
      FeatureViewport.narrowPhone,
      FeatureViewport.phone,
      FeatureViewport.desktop,
    ]) {
      featureTest(
        'choice popups preserve settings labels at ${viewport.name}',
        (f) async {
          await studioSeeded(f);
          final app = await f.launch(
            viewport: viewport,
            initialLocation: displaySettingsRoute,
          );
          final popup = find.byKey(const Key('adaptive-picker-popup'));
          final trigger = find.byKey(const Key('appearance-theme-mode'));
          addTearDown(
            app.tester.platformDispatcher.clearTextScaleFactorTestValue,
          );

          for (final mode in [en.themeModeLight, en.themeModeDark]) {
            if (viewport == FeatureViewport.narrowPhone &&
                mode == en.themeModeDark) {
              app.tester.platformDispatcher.textScaleFactorTestValue = 2;
              await app.settle();
            }
            await app.pick('appearance-theme-mode', mode);
            await app.reveal(trigger);
            final controlBounds = app.tester.getRect(trigger);
            final title = find.text(en.themeModeLabel);
            expect(controlBounds.overlaps(app.tester.getRect(title)), isFalse);

            // Labels remain readable, outside the active fill.
            await app.tap(title);
            expect(popup, findsNothing);
            await app.tapKey('appearance-theme-mode');
            expect(popup, findsOneWidget);
            expect(
              find.descendant(
                of: popup,
                matching: find.text(en.themeModeLabel),
              ),
              findsNothing,
            );
            expect(
              find.descendant(of: popup, matching: find.byType(TextField)),
              findsNothing,
            );
            final popupBounds = app.tester.getRect(popup);
            expect(popupBounds.width, closeTo(controlBounds.width, 1));
            expect(popupBounds.right, closeTo(controlBounds.right, 1));
            expect(popupBounds.left, greaterThanOrEqualTo(0));
            expect(popupBounds.right, lessThanOrEqualTo(viewport.size.width));
            expect(popupBounds.overlaps(controlBounds), isFalse);
            expect(popupBounds.overlaps(app.tester.getRect(title)), isFalse);

            // Outside taps and Escape both cancel. The existing appearance
            // journey covers choosing and persisting a value.
            if (mode == en.themeModeLight) {
              await app.tester.tapAt(app.tester.getCenter(title));
            } else {
              await app.tester.sendKeyEvent(LogicalKeyboardKey.arrowUp);
              await app.tester.sendKeyEvent(LogicalKeyboardKey.escape);
            }
            await app.settle();
            expect(popup, findsNothing);
            expect(app.selected('appearance-theme-mode'), mode);
            expect(app.tester.takeException(), isNull);
          }
        },
      );
    }

    featureTest('the text size steps along the ladder and stops at its ends', (
      f,
    ) async {
      await studioSeeded(f);
      await f.storage.preferences.setTextScale(UiTextScale.standard.token);
      final app = await f.launch(initialLocation: displaySettingsRoute);
      expect(app.textScale, 1);

      Future<void> chord(LogicalKeyboardKey key) async {
        await app.tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
        await app.tester.sendKeyEvent(key);
        await app.tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
        await app.settle();
      }

      await chord(LogicalKeyboardKey.equal);
      expect(app.textScale, UiTextScale.large.factor);
      await chord(LogicalKeyboardKey.equal);
      await chord(LogicalKeyboardKey.equal);
      expect(app.textScale, UiTextScale.extraLarge.factor);
      for (var i = 0; i < 4; i++) {
        await chord(LogicalKeyboardKey.minus);
      }
      expect(app.textScale, UiTextScale.small.factor);

      // Following the system, stepping resolves the device's own factor to the
      // nearest rung first: 1.14 is already near Large, so growing lands on
      // Extra large; stepping down from 1.0 lands on Small, not stuck.
      final device = app.tester.platformDispatcher;
      addTearDown(device.clearTextScaleFactorTestValue);
      await f.storage.preferences.setTextScale(UiTextScale.system.token);
      device.textScaleFactorTestValue = 1.14;
      final grown = await f.restart(initialLocation: displaySettingsRoute);
      expect(grown.textScale, 1.14);
      await chord(LogicalKeyboardKey.equal);
      expect(grown.textScale, UiTextScale.extraLarge.factor);
      await f.storage.preferences.setTextScale(UiTextScale.system.token);
      device.textScaleFactorTestValue = 1;
      final shrunk = await f.restart(initialLocation: displaySettingsRoute);
      await chord(LogicalKeyboardKey.minus);
      expect(shrunk.textScale, UiTextScale.small.factor);
    });
  });

  group('device preferences', () {
    featureTest('every device-wide preference survives a relaunch', (f) async {
      await studioSeeded(f);
      final store = GatedConversationDisplayStore(
        DriftConversationDisplayStore(f.storage.database),
      );
      final overrides = [
        conversationDisplayStoreProvider.overrideWithValue(store),
      ];
      var app = await f.launch(
        overrides: overrides,
        initialLocation: displaySettingsRoute,
      );

      // Out of the box: background sessions hidden, IDE sessions shown, tool
      // display Responsive, the approved conversation defaults.
      expect(app.isOn('settings-show-background-sessions'), isFalse);
      expect(app.isOn('settings-show-vscode-sessions'), isTrue);
      expect(app.selected('tool-display-mode'), en.toolDisplayResponsiveTitle);
      expect(
        app.selected('conversation-font'),
        en.settingsEnhancementFontSize(15),
      );
      expect(app.selected('conversation-spacing'), en.densityComfortable);
      expect(app.isOn('conversation-reading-width'), isFalse);
      await app.reveal(find.byKey(const Key('state-mark-ready')));
      expect(app.selected('state-mark-working'), en.settingsStateColor('blue'));
      expect(app.selected('state-mark-ready'), en.settingsStateColor('orange'));

      await app.pick('state-mark-needs-input', en.settingsStateColor('none'));
      await app.toggle('settings-show-background-sessions');
      await app.toggle('settings-show-vscode-sessions');
      await app.pick('tool-display-mode', en.toolDisplayCollapsedTitle);
      await app.toggle('tools-hide-default');
      await app.pick('conversation-font', en.settingsEnhancementFontSize(19));
      await app.toggle('conversation-reading-width');
      await app.go(generalSettingsRoute);
      expect(
        find.byKey(const Key('settings-keyboard-shortcuts')),
        findsOneWidget,
      );
      expect(find.text(en.settingsDeveloperOptionsTitle), findsNothing);
      expect(find.text(en.settingsReadAloudTitle), findsNothing);
      await app.pick('settings-read-aloud-rate-menu', '1.5×');
      expect(app.isOn('settings-show-debug-views'), isFalse);
      await app.toggle('settings-show-debug-views');
      expect(app.isOn('settings-show-debug-views'), isTrue);

      app = await f.restart(initialLocation: displaySettingsRoute);
      expect(app.isOn('settings-show-background-sessions'), isTrue);
      expect(app.isOn('settings-show-vscode-sessions'), isFalse);
      expect(app.selected('tool-display-mode'), en.toolDisplayCollapsedTitle);
      expect(app.isOn('tools-hide-default'), isTrue);
      expect(
        app.selected('conversation-font'),
        en.settingsEnhancementFontSize(19),
      );
      expect(app.isOn('conversation-reading-width'), isTrue);
      await app.reveal(find.byKey(const Key('state-mark-needs-input')));
      expect(
        app.selected('state-mark-needs-input'),
        en.settingsStateColor('none'),
      );
      await app.go(generalSettingsRoute);
      expect(app.selected('settings-read-aloud-rate-menu'), '1.5×');
      expect(app.isOn('settings-show-debug-views'), isTrue);

      // Stored values no build writes fall back on their own: each preference
      // returns to its default while its neighbours keep what they hold.
      await app.writeRawSetting('show_background_sessions', 'banana');
      await app.writeRawSetting('show_vscode_sessions', 'false');
      await app.writeRawSetting('tool_display_mode', 'sideways');
      await app.writeRawSetting('ui_show_debug_views', 'maybe');
      await app.writeRawSetting(
        'conversation_display',
        '{"fontSize": 99, "messageSpacing": 20, "readingWidth": true, '
            '"marks": {"working": "mauve", "ready": "green"}}',
      );
      app = await f.restart(initialLocation: displaySettingsRoute);
      expect(app.isOn('settings-show-background-sessions'), isFalse);
      expect(app.isOn('settings-show-vscode-sessions'), isFalse);
      expect(app.selected('tool-display-mode'), en.toolDisplayResponsiveTitle);
      expect(
        app.selected('conversation-font'),
        en.settingsEnhancementFontSize(15),
      );
      expect(app.selected('conversation-spacing'), en.densitySpacious);
      expect(app.isOn('conversation-reading-width'), isTrue);
      await app.reveal(find.byKey(const Key('state-mark-ready')));
      expect(app.selected('state-mark-working'), en.settingsStateColor('blue'));
      expect(app.selected('state-mark-ready'), en.settingsStateColor('green'));
      await app.go(generalSettingsRoute);
      expect(app.isOn('settings-show-debug-views'), isFalse);

      // A choice made before the stored ones have loaded is kept next to them.
      await app.writeRawSetting(
        'conversation_display',
        '{"fontSize": 19, "messageSpacing": 12, "readingWidth": false}',
      );
      store.gate = Completer<void>();
      app = await f.restart(initialLocation: displaySettingsRoute);
      await app.pick('conversation-spacing', en.densitySpacious);
      store.gate!.complete();
      await app.settle();
      expect(
        app.selected('conversation-font'),
        en.settingsEnhancementFontSize(19),
      );
      expect(app.selected('conversation-spacing'), en.densitySpacious);
    });
  });

  group('agents', () {
    featureTest('an owner reads the runtimes and manages them', (f) async {
      final studio = await studioSeeded(f);
      final desk = RuntimeDesk(studio);
      final opencode = runtimeStatus(
        agent: 'opencode',
        displayName: 'OpenCode',
        managed: false,
        state: 'unavailable',
        updateAvailable: false,
        pendingChanges: const [],
        runningVersion: null,
        installedVersion: null,
        blockers: null,
        composition: null,
      );
      desk.updates = [runtimeStatus(), opencode];
      final app = await f.launch(initialLocation: settingsRoute);
      await app.openCategory('agents');

      // Ownership policy, recovery controls and what each runtime is doing.
      expect(find.text(en.settingsRuntimeOwnershipNotice), findsOneWidget);
      expect(find.byKey(const Key('settings-runtime-policy')), findsOneWidget);
      expect(find.text(en.settingsUpdateReady), findsOneWidget);
      expect(
        find.text(
          en.settingsRuntimeVersionsRowConfigChanged(
            en.settingsRuntimeVersionsRow('0.144.1', '0.144.1'),
          ),
        ),
        findsOneWidget,
      );
      expect(
        find.text(en.settingsRuntimeBlockersComposition('0', '0', '1', '0')),
        findsOneWidget,
      );
      expect(find.text(en.settingsRestartNow), findsOneWidget);
      expect(find.text(en.settingsForceRestartRuntimeAction), findsNothing);
      // A runtime the server does not own offers no restart at all.
      expect(find.text('OpenCode'), findsOneWidget);
      expect(
        find.byKey(const Key('settings-restart-runtime-opencode')),
        findsNothing,
      );
      expect(app.isOn('settings-quota-warnings'), isFalse);

      // The idle policy warns first; cancelling reaches the broker with
      // nothing.
      await app.pick('settings-runtime-policy', en.settingsPolicyWhenIdle);
      expect(
        find.text(en.settingsIdleTerminalsDisconnectTitle),
        findsOneWidget,
      );
      await app.cancelDialog();
      expect(desk.policyWrites, isEmpty);
      expect(
        app.selected('settings-runtime-policy'),
        en.settingsPolicyWhenDetached,
      );
      await app.pick('settings-runtime-policy', en.settingsPolicyWhenIdle);
      await app.confirm(en.settingsUseIdlePolicy);
      expect(desk.policyWrites, ['when-idle']);
      expect(
        app.selected('settings-runtime-policy'),
        en.settingsPolicyWhenIdle,
      );

      // A runtime with a change pending restarts to apply it; once nothing is
      // pending the same control is a forced restart with its own wording.
      desk.onRestart = (_) => desk.updates = [currentRuntime(), opencode];
      await app.tapKey('settings-restart-runtime-codex');
      expect(
        find.text(en.settingsRestartRuntimeConfirmTitle('Codex')),
        findsOneWidget,
      );
      expect(
        find.text(en.settingsForceRestartRuntimeConfirmBody),
        findsNothing,
      );
      await app.confirm(en.settingsRestartNow);
      expect(desk.restarts, ['codex']);
      expect(find.text(en.settingsRuntimeNoRestartNeeded), findsOneWidget);
      expect(find.text(en.settingsUpdateReady), findsNothing);
      await app.tapKey('settings-restart-runtime-codex');
      expect(
        find.text(en.settingsForceRestartRuntimeConfirmTitle('Codex')),
        findsOneWidget,
      );
      expect(
        find.text(en.settingsForceRestartRuntimeConfirmBody),
        findsOneWidget,
      );
      await app.cancelDialog();
      expect(desk.restarts, ['codex']);

      // A restart that fails says so and keeps the last status on screen.
      desk.restartFails = true;
      await app.tapKey('settings-restart-runtime-codex');
      await app.confirm(en.settingsForceRestartRuntimeAction);
      expect(
        find.byKey(const Key('settings-runtime-action-error')),
        findsOneWidget,
      );
      expect(find.text(en.settingsRuntimeNoRestartNeeded), findsOneWidget);
      expect(desk.restarts, ['codex']);

      // Restart everything asks first.
      await app.tapKey('settings-restart-everything');
      expect(
        find.text(en.settingsRestartEverythingConfirmTitle),
        findsOneWidget,
      );
      await app.cancelDialog();
      expect(desk.restartAllCalls, 0);
      await app.tapKey('settings-restart-everything');
      await app.confirm(en.settingsRestartEverythingAction);
      expect(desk.restartAllCalls, 1);
      expect(find.widgetWithText(SelectableText, 'scheduled'), findsOneWidget);

      // A pending runtime that cleared its own gate is never called blocked.
      desk.updates = [
        runtimeStatus(
          agent: 'opencode',
          displayName: 'OpenCode',
          autoRestartReady: true,
          pendingChanges: const ['binary-version'],
          runningVersion: '1.0.0',
          installedVersion: '1.1.0',
          blockers: null,
          composition: null,
        ),
      ];
      expect(app.isOn('settings-quota-warnings'), isFalse);
      await app.toggle('settings-quota-warnings');
      expect(desk.quotaPreferenceWrites, [true]);
      expect(app.isOn('settings-quota-warnings'), isTrue);
      expect(find.text(en.settingsUpdateReady), findsOneWidget);
      expect(find.text(en.settingsRuntimeNoBlockingSessions), findsOneWidget);
      expect(find.text(en.settingsRuntimeActivityUnavailable), findsNothing);
    });
  });

  group('quota', () {
    featureTest('Home retains quota across visits and preserves its layout '
        'during an explicit refresh', (f) async {
      final studio = await studioSeeded(f);
      final desk = RuntimeDesk(studio)
        ..quotaBody = quotaSnapshot({
          'codex': quotaProvider('codex', buckets: [quotaBucket()]),
        });
      final app = await f.launch();
      await app.tapKey('overview-quota-choose');
      await app.tapKey('overview-quota-provider-codex');
      await app.tapKey('overview-quota-done');
      final row = find.byKey(const Key('settings-quota-row-codex-5h'));
      await app.waitFor(row);
      final reads = desk.quotaReads;
      // Retention counts from leaving Home, so a long stay there does not
      // leave the next visit without its reading.
      await app.elapse(const Duration(minutes: 2));
      await app.go(settingsRoute);
      await app.openCategory('general');
      await app.go(sessionsRoute);
      await app.waitFor(row);
      expect(desk.quotaReads, reads);

      final quota = find.byKey(const Key('workspace-overview-quota'));
      final size = app.tester.getSize(quota);
      final hold = studio.hold('GET', '/api/tokdash/quota');
      addTearDown(hold.release);
      await app.tapKey('overview-quota-refresh');
      expect(hold.arrivals, 1);
      expect(row, findsOneWidget);
      expect(app.tester.getSize(quota), size);
      desk.quotaBody = quotaSnapshot({
        'codex': quotaProvider('codex', buckets: [quotaBucket(remaining: 78)]),
      });
      hold.release();
      await app.waitFor(find.text('78%'));

      await app.go(settingsRoute);
      await app.openCategory('general');
      await app.elapse(const Duration(minutes: 1, seconds: 1));
      final beforeReturn = desk.quotaReads;
      final reload = studio.hold('GET', '/api/tokdash/quota');
      addTearDown(reload.release);
      await app.go(sessionsRoute);
      await app.pumpUntil(
        () => reload.arrivals == 1,
        reason: 'The expired reading is read again',
      );
      // The cold load reserves the space the last reading occupied.
      expect(row, findsNothing);
      expect(app.tester.getSize(quota), size);
      reload.release();
      await app.waitFor(row);
      expect(desk.quotaReads, greaterThan(beforeReturn));
    });

    featureTest('Overview saves chosen providers per broker without changing '
        'quota warning consent', (f) async {
      final studio = f.network.add('http://studio.test:7734');
      await f.storage.seedServer(studio, displayName: 'Studio');
      final now = DateTime.now();
      final reset = now.add(const Duration(hours: 3));
      final weekly = reset.add(const Duration(days: 3));
      final desk = RuntimeDesk(studio)
        ..quotaBody = quotaSnapshot({
          'codex':
              quotaProvider(
                  'codex',
                  buckets: [
                    for (final bucket in [
                      quotaBucket(),
                      quotaBucket(id: '7d', label: 'Weekly', remaining: 81),
                    ])
                      bucket
                        ..['account'] = 'shared'
                        ..['captured_at'] = now
                            .subtract(const Duration(days: 1))
                            .millisecondsSinceEpoch,
                  ],
                )
                // It tried again just now, but its numbers are a day old.
                ..['updated_at'] = now.millisecondsSinceEpoch,
          'claude': quotaProvider(
            'claude',
            buckets: [
              quotaBucket(
                id: 'session',
                label: 'Session',
                remaining: 96,
                resetsAt: reset,
              ),
              quotaBucket(
                id: 'weekly_all',
                label: 'Weekly',
                remaining: 21,
                resetsAt: weekly,
              ),
              quotaBucket(
                id: 'weekly_scoped_fable',
                label: 'Fable',
                remaining: 100,
              ),
            ],
          ),
          'grok': quotaProvider('grok', buckets: [quotaBucket()]),
          'minimax': quotaProvider('minimax', buckets: [quotaBucket()]),
          'zai': quotaProvider('zai', buckets: [quotaBucket()]),
        });
      final tower = f.network.add('http://tower.test:7734');
      final towerDesk = RuntimeDesk(tower);
      final weeklyWindow = quotaBucket(
        id: 'weekly_all',
        label: 'Weekly',
        resetsAt: weekly,
      );
      towerDesk.quotaBody = quotaSnapshot({
        'codex':
            quotaProvider(
                'codex',
                buckets: [
                  quotaBucket(remaining: 78)
                    ..['account'] = 'shared'
                    ..['captured_at'] = now
                        .subtract(const Duration(hours: 1))
                        .millisecondsSinceEpoch,
                ],
              )
              ..['updated_at'] = now
                  .subtract(const Duration(hours: 1))
                  .millisecondsSinceEpoch,
        'claude': quotaProvider(
          'claude',
          buckets: [
            quotaBucket(
              id: 'session',
              resetsAt: reset.add(const Duration(seconds: 60)),
            ),
            weeklyWindow,
          ],
        ),
        'grok': quotaProvider('grok', buckets: [quotaBucket(remaining: 12)]),
      });
      await f.storage.seedServer(tower, displayName: 'Tower', active: false);
      final lab = f.network.add('http://lab.test:7734')..reachable = false;
      await f.storage.seedServer(lab, displayName: 'Lab', active: false);
      var app = await f.launch();
      await app.tapKey('overview-quota-choose');
      await app.tapKey('overview-quota-provider-codex');
      await app.tapKey('overview-quota-provider-claude');
      await app.tapKey('overview-quota-provider-grok');
      await app.tapKey('overview-quota-provider-minimax');
      await app.tapKey('overview-quota-provider-zai');
      await app.tapKey('overview-quota-done');
      final quota = find.byKey(const Key('workspace-overview-quota'));
      Finder inQuota(String text) =>
          find.descendant(of: quota, matching: find.text(text));
      // Nobody has chosen providers on Tower, so it follows this server.
      await app.waitFor(inQuota('12%'));
      expect(inQuota('Studio, Tower'), findsNWidgets(2));
      await app.tapKey('usage-scope-current');
      await app.waitFor(find.byKey(const Key('settings-quota-row-codex-7d')));
      await app.waitFor(find.byKey(const Key('settings-quota-row-codex-5h')));
      expect(
        find.byKey(const Key('settings-quota-row-codex-7d')),
        findsOneWidget,
      );
      expect(
        find.byKey(const Key('settings-quota-row-claude-session')),
        findsOneWidget,
      );
      final providers = [
        for (final id in ['codex', 'claude', 'grok', 'minimax', 'zai'])
          find.byKey(Key('settings-quota-provider-$id')),
      ];
      void expectPackedColumns(int count) {
        final columns = <double, List<Rect>>{};
        for (final provider in providers) {
          final bounds = app.tester.getRect(provider);
          columns.putIfAbsent(bounds.left, () => []).add(bounds);
        }
        expect(columns, hasLength(count));
        final gap = app.tester.view.physicalSize.width < 600 ? 12.0 : 16.0;
        for (final cards in columns.values) {
          cards.sort((a, b) => a.top.compareTo(b.top));
          for (var i = 1; i < cards.length; i++) {
            expect(cards[i].top - cards[i - 1].bottom, closeTo(gap, .01));
          }
        }
      }

      for (final width in [320.0, 390.0, 768.0, 1440.0]) {
        app.tester.view.physicalSize = Size(width, 844);
        await app.settle();
        final codex = find.byKey(const Key('settings-quota-provider-codex'));
        final claude = find.byKey(const Key('settings-quota-provider-claude'));
        expect(
          app.tester.getTopLeft(codex).dy,
          app.tester.getTopLeft(claude).dy,
        );
        expect(
          app.tester.getTopLeft(claude).dx,
          greaterThan(app.tester.getTopLeft(codex).dx),
        );
        expect(
          find.descendant(of: claude, matching: find.byType(QuotaLiquidGauge)),
          findsNWidgets(3),
        );
        expectPackedColumns(2);
        // The third card fills the space under the shorter first card,
        // without waiting for Claude's extra window to finish the row.
        final grok = app.tester.getRect(providers[2]);
        expect(grok.left, app.tester.getRect(codex).left);
        expect(grok.top, lessThan(app.tester.getRect(claude).bottom));
        expect(app.tester.takeException(), isNull);
        await app.reveal(find.byKey(const Key('workspace-overview-quota')));
        await app.captureReview('quota-packed-light-${width.toInt()}');
      }
      app.tester.view.physicalSize = const Size(320, 844);
      app.tester.platformDispatcher.textScaleFactorTestValue = 2;
      addTearDown(app.tester.platformDispatcher.clearTextScaleFactorTestValue);
      await app.settle();
      expectPackedColumns(1);
      expect(app.tester.takeException(), isNull);
      app.tester.platformDispatcher.clearTextScaleFactorTestValue();
      app.tester.view.physicalSize = const Size(390, 844);
      await app.settle();
      expect(desk.quotaPreferenceWrites, isEmpty);
      await app.tapKey('overview-quota-choose');
      await app.tapKey('overview-quota-provider-codex');
      await app.dismissModal();
      expect(
        find.byKey(const Key('settings-quota-row-codex-5h')),
        findsOneWidget,
      );
      await f.storage.preferences.setThemeMode('dark');
      app = await f.restart();
      expect(app.theme.brightness, Brightness.dark);
      await app.tapKey('usage-scope-current');
      expectPackedColumns(2);
      await app.reveal(find.byKey(const Key('workspace-overview-quota')));
      await app.captureReview('quota-packed-dark-desktop');
      expect(
        find.byKey(const Key('settings-quota-row-codex-5h')),
        findsOneWidget,
      );
      await app.switchServer(tower.baseUri.toString());
      await app.tapKey('usage-scope-all');
      await app.waitFor(inQuota(en.overviewQuotaReporting(2, 3)));
      expect(inQuota('Lab'), findsNothing);
      expect(inQuota('78%'), findsNothing);
      expect(inQuota('Studio'), findsNWidgets(5));

      await app.tapKey('usage-scope-current');
      expect(providers.first, findsNothing);
      await app.tapKey('usage-scope-all');
      await app.tapKey('overview-quota-choose');
      expect(find.text(en.overviewQuotaChooseFor('Tower')), findsOneWidget);
      await app.tapKey('overview-quota-provider-codex');
      await app.tapKey('overview-quota-provider-claude');
      await app.tapKey('overview-quota-done');
      // Each pair shares an account ID or matching resets.
      await app.waitFor(inQuota('78%'));
      expect(providers.first, findsOneWidget);
      expect(providers[1], findsOneWidget);
      expect(inQuota('Studio, Tower'), findsNWidgets(2));
      expect(inQuota('81%'), findsNothing);
      expect(inQuota('12%'), findsNothing);

      // A shared weekly window now disagrees, despite the matching session.
      weeklyWindow['resets_at'] = weekly
          .add(const Duration(seconds: 61))
          .millisecondsSinceEpoch;
      await app.tapKey('overview-quota-refresh');
      await app.waitFor(inQuota('Tower'));
      expect(providers[1], findsNWidgets(2));
      expect(inQuota('Studio, Tower'), findsOneWidget);
      // A provider name alone never joins two default accounts.
      await app.tapKey('overview-quota-choose');
      await app.tapKey('overview-quota-provider-grok');
      await app.tapKey('overview-quota-done');
      await app.waitFor(inQuota('12%'));
      expect(providers[2], findsNWidgets(2));
      await app.reveal(quota);
      await app.captureReview('quota-all-servers');

      await app.switchServer(studio.baseUri.toString());
      await app.tapKey('usage-scope-current');
      await app.waitFor(inQuota('81%'));
      expect(inQuota('78%'), findsNothing);
      final slow = tower.hold('GET', '/api/tokdash/quota');
      try {
        await app.tapKey('usage-scope-all');
        await app.waitFor(inQuota('Studio'));
        expect(slow.arrivals, 1);
        expect(inQuota('81%'), findsOneWidget);
      } finally {
        slow.release();
      }
      await app.waitFor(inQuota('Studio, Tower'));
      expect(inQuota('78%'), findsOneWidget);
      expect(desk.quotaPreferenceWrites, isEmpty);
      expect(towerDesk.quotaPreferenceWrites, isEmpty);
    });
    featureTest(
      'the quota panel states what remains in every window it can read',
      semantics: true,
      (f) async {
        final studio = await studioSeeded(f);
        final desk = RuntimeDesk(studio);
        final app = await f.launch(initialLocation: settingsRoute);
        final now = DateTime.now();

        // Advance the controlled clock past retention while quota is hidden.
        // Returning then reads the next state through the normal screen flow.
        Future<void> read(Map<String, Object?> body) async {
          desk.quotaBody = body;
          await app.openCategory('general');
          await app.elapse(const Duration(minutes: 1, seconds: 1));
          await app.openCategory('agents');
          await app.waitFor(find.byKey(const Key('settings-quota-panel')));
        }

        final panel = find.byKey(const Key('settings-quota-panel'));
        Finder inPanel(String text) =>
            find.descendant(of: panel, matching: find.text(text));
        List<QuotaLiquidGauge> reserves() => app.tester
            .widgetList<QuotaLiquidGauge>(
              find.descendant(
                of: panel,
                matching: find.byType(QuotaLiquidGauge),
              ),
            )
            .toList();
        String label(String key) =>
            app.tester.getSemantics(find.byKey(Key(key))).label;

        // One recorded multi-provider reading.
        await read(
          quotaSnapshot({
            'codex': quotaProvider(
              'codex',
              resetCredits: quotaResetCredits(2, [
                now.add(const Duration(days: 29, hours: 2)),
                now.add(const Duration(days: 22, hours: 8)),
              ]),
              buckets: [
                quotaBucket(
                  resetsAt: now.add(const Duration(hours: 3, minutes: 30)),
                ),
                quotaBucket(
                  id: '7d',
                  label: 'Weekly',
                  remaining: 80,
                  resetsAt: now.add(const Duration(days: 4, hours: 2)),
                ),
                quotaBucket(
                  id: 'codex_bengalfox_5h',
                  label: 'GPT-5.3-Codex-Spark \u00b7 5-hour',
                  remaining: 100,
                ),
                quotaBucket(
                  id: 'codex_redpanda_7d',
                  label: 'GPT-6-Codex-Nova \u00b7 7-day',
                  remaining: 90,
                ),
              ],
            ),
            'claude': quotaProvider(
              'claude',
              estimated: true,
              buckets: [
                quotaBucket(id: 'session', label: 'Session', remaining: 20),
                quotaBucket(
                  id: 'weekly_all',
                  label: 'Weekly All',
                  remaining: 8,
                ),
                quotaBucket(
                  id: 'weekly_scoped_fable',
                  label: 'Fable',
                  remaining: 60,
                ),
              ],
            ),
            'opencode_go': quotaProvider(
              'opencode_go',
              buckets: [
                quotaBucket(
                  id: 'rolling',
                  label: 'Rolling (5h)',
                  remaining: 73,
                ),
                quotaBucket(id: 'monthly', label: 'Monthly', remaining: 62),
              ],
            ),
            'zai': quotaProvider(
              'zai',
              buckets: [
                quotaBucket(id: 'primary', remaining: 92),
                quotaBucket(id: 'win_15h', label: '15h burst', remaining: 50),
              ],
            ),
            'antigravity': quotaProvider(
              'antigravity',
              buckets: [
                quotaBucket(
                  id: 'gemini-2.5-pro',
                  label: 'Gemini 2.5 Pro',
                  remaining: 74,
                ),
                quotaBucket(
                  id: 'gemini-3-pro',
                  label: 'Gemini 3 Pro',
                  remaining: 41,
                  resetsAt: now.add(const Duration(hours: 3, minutes: 30)),
                ),
                quotaBucket(
                  id: 'claude-sonnet',
                  label: 'Claude Sonnet',
                  remaining: 82,
                ),
                quotaBucket(
                  id: 'gpt-oss',
                  label: 'GPT OSS',
                  remaining: 24,
                  resetsAt: now.add(const Duration(hours: 2, minutes: 30)),
                ),
                quotaBucket(
                  id: 'experimental-model',
                  label: 'Experimental model',
                  remaining: 3,
                ),
              ],
            ),
            'zeta': quotaProvider(
              'zeta',
              buckets: [
                quotaBucket(
                  id: 'limit_9',
                  label: 'Turbo credits',
                  remaining: 33,
                ),
              ],
            ),
            'minimax': quotaProvider(
              'minimax',
              buckets: [
                quotaBucket(
                  id: 'global_general_7d',
                  label: 'Weekly',
                  remaining: null,
                ),
              ],
            ),
            'kimi': quotaEmptyShell('kimi'),
          }),
        );
        for (final name in [
          'Codex',
          'Claude',
          'OpenCode Go',
          'Z.ai',
          'Antigravity',
          'Zeta',
          'MiniMax',
        ]) {
          expect(inPanel(name), findsOneWidget, reason: name);
        }
        // An unconfigured provider shell is not a provider.
        expect(inPanel('Kimi'), findsNothing);
        // Every five-hour window reads "5-hour", whatever its id; only a whole
        // "5h" is one; a model-scoped pool names its model; Claude's scoped
        // Fable quota stays apart from weekly-all.
        expect(find.text('Rolling (5h)'), findsNothing);
        expect(find.text('5-hour window'), findsNothing);
        expect(inPanel('15h burst'), findsOneWidget);
        expect(inPanel('Monthly'), findsOneWidget);
        expect(inPanel('Sparks 5-hour'), findsOneWidget);
        expect(inPanel('GPT-6-Codex-Nova Weekly'), findsOneWidget);
        expect(inPanel('Fable Weekly'), findsOneWidget);
        expect(find.text('Weekly All'), findsNothing);
        // Antigravity's per-model readings collapse into two pools.
        expect(
          inPanel(en.settingsQuotaAntigravityGeminiModels),
          findsOneWidget,
        );
        expect(
          inPanel(en.settingsQuotaAntigravityClaudeGptModels),
          findsOneWidget,
        );
        expect(inPanel('41%'), findsOneWidget);
        expect(inPanel('24%'), findsOneWidget);
        expect(find.text('74%'), findsNothing);
        expect(find.text('Experimental model'), findsNothing);
        expect(
          label('settings-quota-row-antigravity-pool-gemini'),
          contains('Antigravity Gemini models 5-hour'),
        );
        // A reading the broker could not give remains explicitly unknown.
        expect(inPanel(en.settingsQuotaNoReadings), findsOneWidget);
        // Fresh rows: percent, reset time, one spoken summary per row.
        expect(inPanel('42%'), findsOneWidget);
        expect(inPanel('80%'), findsOneWidget);
        expect(inPanel('Resets in 3 h'), findsWidgets);
        expect(inPanel('Resets in 4 days'), findsOneWidget);
        final codex5h = label('settings-quota-row-codex-5h');
        expect(codex5h, contains('Codex 5-hour'));
        expect(codex5h, contains('42% remaining'));
        expect(codex5h, contains('Resets in 3 h'));
        // Every displayed window gets a liquid reserve, including all three
        // Claude limits. Colors preserve warning and critical severity.
        expect(
          find.descendant(
            of: find.byKey(const Key('settings-quota-provider-claude')),
            matching: find.byType(QuotaLiquidGauge),
          ),
          findsNWidgets(3),
        );
        expect(
          find.descendant(
            of: panel,
            matching: find.byType(LinearProgressIndicator),
          ),
          findsNothing,
        );
        final warning = app.tester.widget<QuotaLiquidGauge>(
          find.descendant(
            of: find.byKey(const Key('settings-quota-row-claude-session')),
            matching: find.byType(QuotaLiquidGauge),
          ),
        );
        expect(warning.color, app.tokens.statusNeedsInput);
        final critical = app.tester.widget<QuotaLiquidGauge>(
          find.descendant(
            of: find.byKey(const Key('settings-quota-row-claude-weekly_all')),
            matching: find.byType(QuotaLiquidGauge),
          ),
        );
        expect(critical.color, app.tokens.statusError);
        expect(
          reserves().where(
            (reserve) => reserve.color == app.tokens.statusWorking,
          ),
          isNotEmpty,
        );
        expect(inPanel(en.settingsQuotaEstimated), findsOneWidget);
        // Reset credits sit under their provider's windows, only for those that
        // hold some.
        expect(inPanel(en.settingsQuotaResetCredits), findsOneWidget);
        expect(
          inPanel(en.settingsQuotaResetCreditsAvailable(2)),
          findsOneWidget,
        );
        expect(
          inPanel(en.settingsQuotaResetCreditsExpireInDays(2, 22)),
          findsOneWidget,
        );
        expect(
          label('settings-quota-reset-credits-codex'),
          contains('2 available'),
        );
        expect(
          app.tester
              .getTopLeft(
                find.byKey(const Key('settings-quota-reset-credits-codex')),
              )
              .dy,
          greaterThan(
            app.tester
                .getBottomLeft(
                  find.byKey(const Key('settings-quota-row-codex-7d')),
                )
                .dy,
          ),
        );
        expect(
          find.byKey(const Key('settings-quota-reset-credits-zai')),
          findsNothing,
        );

        // A provider that is failing keeps its last readings, marked Stale; a
        // failing bucket marks only its own row; a shell with no detail but a
        // failing status is still a failure.
        await read(
          quotaSnapshot({
            'codex': quotaProvider(
              'codex',
              status: 'fetch_error',
              statusDetail: 'fetch_error',
              buckets: [quotaBucket(remaining: 55)],
            ),
            'claude': quotaProvider(
              'claude',
              status: 'fetch_error',
              statusDetail: 'fetch_error',
            ),
            'grok': quotaProvider('grok', status: 'fetch_error'),
            'zai': quotaProvider(
              'zai',
              buckets: [
                quotaBucket(remaining: 77),
                quotaBucket(
                  id: '7d',
                  label: 'Weekly',
                  remaining: 80,
                  status: 'fetch_error',
                ),
              ],
            ),
          }),
        );
        expect(inPanel('55%'), findsOneWidget);
        expect(inPanel(en.settingsQuotaStale), findsNWidgets(4));
        expect(inPanel(en.settingsQuotaNoReadings), findsNWidgets(2));
        expect(label('settings-quota-row-zai-7d'), contains('Stale'));
        expect(label('settings-quota-row-zai-5h'), isNot(contains('Stale')));

        // Reset credits: none to spend, no row; the last two days read amber;
        // an expired credit is ignored; with no future expiry the count stands
        // alone.
        await read(
          quotaSnapshot({
            'codex': quotaProvider(
              'codex',
              resetCredits: quotaResetCredits(1, [
                now.subtract(const Duration(days: 1)),
                now.add(const Duration(hours: 30)),
              ]),
              buckets: [quotaBucket()],
            ),
            'claude': quotaProvider(
              'claude',
              resetCredits: quotaResetCredits(0, const []),
              buckets: [quotaBucket(id: 'session')],
            ),
            'zai': quotaProvider(
              'zai',
              resetCredits: quotaResetCredits(1, [
                now.subtract(const Duration(hours: 1)),
              ]),
              buckets: [quotaBucket()],
            ),
          }),
        );
        final tomorrow = app.tester.widget<Text>(
          inPanel(en.settingsQuotaResetCreditsExpireTomorrow(1)),
        );
        expect(tomorrow.style?.color, app.tokens.statusNeedsInput);
        expect(inPanel(en.settingsQuotaResetCredits), findsNWidgets(2));
        expect(
          find.byKey(const Key('settings-quota-reset-credits-claude')),
          findsNothing,
        );
        expect(
          find.descendant(
            of: find.byKey(const Key('settings-quota-reset-credits-zai')),
            matching: find.textContaining('xpires'),
          ),
          findsNothing,
        );

        // The language of the app is the language of the plurals.
        await app.container
            .read(localeControllerProvider.notifier)
            .setLocale(const Locale('es'));
        await read(
          quotaSnapshot({
            'codex': quotaProvider(
              'codex',
              resetCredits: quotaResetCredits(1, [
                now.add(const Duration(days: 5, hours: 1)),
              ]),
              buckets: [quotaBucket()],
            ),
          }),
        );
        expect(inPanel('Créditos de reinicio'), findsOneWidget);
        expect(inPanel('1 disponible'), findsOneWidget);
        expect(inPanel('Caduca en 5 días'), findsOneWidget);
        await app.container
            .read(localeControllerProvider.notifier)
            .setLocale(const Locale('en'));
        await app.settle();

        // What no reading can be made of says so without naming internals.
        for (final body in <Map<String, Object?>>[
          quotaSnapshot({
            'codex': quotaEmptyShell('codex'),
            'kimi': quotaEmptyShell('kimi'),
          }),
          {
            'ok': false,
            'baseUrl': 'http://127.0.0.1:55423',
            'endpoint': '/api/quota',
            'error':
                'GET http://127.0.0.1:55423/api/quota failed: ECONNREFUSED',
          },
        ]) {
          await read(body);
          expect(inPanel(en.settingsQuotaUnavailable), findsOneWidget);
          expect(find.textContaining('ECONNREFUSED'), findsNothing);
          expect(find.textContaining('127.0.0.1'), findsNothing);
        }
        desk.quotaFails = true;
        await read(const {});
        expect(inPanel(en.settingsQuotaUnavailable), findsOneWidget);
        // Settings itself still works with the quota read down.
        expect(
          find.byKey(const Key('settings-runtime-policy')),
          findsOneWidget,
        );
        desk.quotaFails = false;
        await read(quotaSnapshot(const {}, enabled: false));
        expect(inPanel(en.settingsQuotaMonitoringOff), findsOneWidget);
        expect(app.tester.takeException(), isNull);
      },
    );
  });

  group('switching servers', () {
    featureTest(
      'a paired peer and a held answer from another server change nothing here',
      (f) async {
        final studio = await studioSeeded(f);
        final tower = f.network.add('http://tower.test:7734', machine: 'tower');
        await f.storage.seedServer(tower, active: false);
        final studioDesk = RuntimeDesk(studio)
          ..workspaceBrowsing = false
          ..quotaBody = quotaSnapshot({
            'codex': quotaProvider('codex', buckets: [quotaBucket()]),
          });
        final towerDesk = RuntimeDesk(tower)
          ..principal = 'peer'
          ..workspaceBrowsing = true
          ..updates = [
            runtimeStatus(
              agent: 'opencode',
              displayName: 'OpenCode',
              state: 'current',
              updateAvailable: false,
              pendingChanges: const [],
              blockers: null,
              composition: null,
            ),
          ]
          ..quotaBody = quotaSnapshot({
            'zai': quotaProvider('zai', buckets: [quotaBucket(remaining: 77)]),
          });
        final app = await f.launch(initialLocation: settingsRoute);
        await app.openCategory('agents');
        expect(find.text('Codex'), findsWidgets);
        expect(
          find.byKey(const Key('settings-runtime-policy')),
          findsOneWidget,
        );
        expect(find.text('42%'), findsOneWidget);

        // Owner on studio: the workspace-browsing gate asks before it moves.
        await app.openCategory('broker');
        expect(app.isOn('settings-workspace-browsing'), isFalse);
        await app.toggle('settings-workspace-browsing');
        expect(
          find.text(en.settingsWorkspaceBrowsingEnableTitle),
          findsOneWidget,
        );
        await app.cancelDialog();
        expect(studioDesk.workspaceWrites, isEmpty);
        await app.toggle('settings-workspace-browsing');
        await app.confirm(en.settingsWorkspaceBrowsingEnableAction);
        expect(studioDesk.workspaceWrites, [true]);

        // Studio's quota read and its restart-everything are both still out
        // when the user moves to the tower.
        await app.openCategory('general');
        await app.elapse(const Duration(minutes: 1, seconds: 1));
        final quotaHold = studio.hold('GET', '/api/tokdash/quota');
        final restartHold = studio.hold('POST', '/api/broker/restart-all');
        await app.openCategory('agents');
        await app.pumpUntil(
          () => quotaHold.arrivals == 1,
          reason: 'The expired quota cache starts the held broker read',
        );
        await app.tapKey('settings-restart-everything');
        await app.confirm(en.settingsRestartEverythingAction);
        expect(restartHold.arrivals, 1);
        await app.switchServer(tower.baseUri.toString());
        await app.waitFor(find.text('OpenCode'));

        // Settings follows the switch with no reload, and a paired peer sees
        // the
        // status but none of the owner's controls.
        expect(find.text('OpenCode'), findsOneWidget);
        expect(find.text('Codex'), findsNothing);
        for (final key in [
          'settings-runtime-policy',
          'settings-restart-everything',
          'settings-quota-warnings',
        ]) {
          expect(find.byKey(Key(key)), findsNothing, reason: key);
        }
        await app.waitFor(find.text('77%'));

        // The answers studio gives now land nowhere.
        quotaHold.release();
        restartHold.release();
        await app.settle();
        await app.elapse(const Duration(seconds: 1));
        expect(find.text('42%'), findsNothing);
        expect(find.text('77%'), findsOneWidget);
        expect(find.text('scheduled'), findsNothing);

        // A peer can see the workspace-browsing gate and not move it.
        await app.openCategory('broker');
        expect(app.isOn('settings-workspace-browsing'), isTrue);
        expect(app.isEnabled('settings-workspace-browsing'), isFalse);
        expect(
          find.text(en.settingsWorkspaceBrowsingOwnerOnly),
          findsOneWidget,
        );

        // Back on studio, a change reaches studio and only studio.
        await app.switchServer(studio.baseUri.toString());
        await app.openCategory('agents');
        await app.waitFor(find.byKey(const Key('settings-runtime-policy')));
        await app.pick('settings-runtime-policy', en.settingsPolicyWhenIdle);
        await app.confirm(en.settingsUseIdlePolicy);
        expect(studioDesk.policyWrites, ['when-idle']);
        expect(towerDesk.policyWrites, isEmpty);
        expect(towerDesk.restartAllCalls, 0);

        // With Settings closed no server's quota is read on a switch.
        await app.openCategory('general');
        final reads = (studioDesk.quotaReads, towerDesk.quotaReads);
        await app.switchServer(tower.baseUri.toString());
        await app.switchServer(studio.baseUri.toString());
        expect((studioDesk.quotaReads, towerDesk.quotaReads), reads);
      },
    );
  });

  group('platform switches', () {
    featureTest('closing and background switches show only where they apply', (
      f,
    ) async {
      await studioSeeded(f);
      var launched = false;
      Future<AppDriver> launchOn(TargetPlatform platform) async {
        debugDefaultTargetPlatformOverride = platform;
        if (launched) {
          return f.restart(initialLocation: notificationSettingsRoute);
        }
        launched = true;
        return f.launch(
          initialLocation: notificationSettingsRoute,
          // The notification page asks the OS plugin what it manages.
          overrides: [
            sessionLocalNotificationAdapterProvider.overrideWithValue(
              FlutterLocalNotificationSink(backend: FakeNotificationBackend()),
            ),
          ],
        );
      }

      const keepRunning = 'settings-desktop-keep-running';
      const background = 'settings-android-background-connection';
      Finder none(String key) => find.byKey(Key(key));

      // Windows and macOS keep running in the background until told otherwise.
      var app = await launchOn(TargetPlatform.windows);
      expect(app.isOn(keepRunning), isTrue);
      expect(
        find.descendant(
          of: none(keepRunning),
          matching: find.text(en.desktopKeepRunningSubtitleWindows),
        ),
        findsOneWidget,
      );
      expect(none(background), findsNothing);
      await app.toggle(keepRunning);
      expect(app.isOn(keepRunning), isFalse);
      app = await launchOn(TargetPlatform.macOS);
      expect(app.isOn(keepRunning), isFalse);
      expect(
        find.descendant(
          of: none(keepRunning),
          matching: find.text(en.desktopKeepRunningSubtitleMacos),
        ),
        findsOneWidget,
      );
      await app.toggle(keepRunning);
      app = await launchOn(TargetPlatform.macOS);
      expect(app.isOn(keepRunning), isTrue);
      expect(none(background), findsNothing);

      // Where closing the window quits there is nothing to keep running.
      app = await launchOn(TargetPlatform.linux);
      expect(none(keepRunning), findsNothing);
      expect(none(background), findsNothing);

      // Android stays connected in the background only once enabled, and only
      // while notifications are on.
      app = await launchOn(TargetPlatform.android);
      expect(none(keepRunning), findsNothing);
      expect(app.isOn(background), isFalse);
      expect(app.isEnabled(background), isFalse);
      await app.writeRawSetting('local_session_notifications_enabled', 'true');
      app = await launchOn(TargetPlatform.android);
      expect(app.isOn(background), isFalse);
      expect(app.isEnabled(background), isTrue);
      await app.toggle(background);
      expect(app.isOn(background), isTrue);
      app = await launchOn(TargetPlatform.android);
      expect(app.isOn(background), isTrue);
      await app.writeRawSetting('local_session_notifications_enabled', 'false');
      app = await launchOn(TargetPlatform.android);
      expect(app.isOn(background), isFalse);
      expect(app.isEnabled(background), isFalse);
    });

    featureTest('full screen on Android hides the bars of the phone, and the '
        "session's bar stands beside the camera hole", (f) async {
      final studio = await studioSeeded(f);
      studio.addSession('s1', 'Fix login', cwd: '/work/studio');
      final modes = <Object?>[];
      f.tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        (call) async {
          if (call.method.startsWith('SystemChrome.setEnabledSystemUI')) {
            modes.add(call.arguments);
          }
          return null;
        },
      );
      addTearDown(
        () => f.tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
          SystemChannels.platform,
          null,
        ),
      );
      const fullScreen = 'appearance-full-screen';
      var app = await f.launch(
        viewport: FeatureViewport.phone,
        initialLocation: appearanceSettingsRoute,
      );
      expect(app.isOn(fullScreen), isFalse);
      expect(modes, isEmpty);
      await app.toggle(fullScreen);
      expect(modes, ['SystemUiMode.immersiveSticky']);

      // Android keeps the strip of the hole from the page.
      const hole = Rect.fromLTWH(180, 0, 30, 36);
      final view = f.tester.view
        ..padding = const FakeViewPadding(top: 36)
        ..viewPadding = const FakeViewPadding(top: 36)
        ..displayFeatures = const [
          DisplayFeature(
            bounds: hole,
            type: DisplayFeatureType.cutout,
            state: DisplayFeatureState.unknown,
          ),
        ];
      addTearDown(() {
        view
          ..resetPadding()
          ..resetViewPadding()
          ..resetDisplayFeatures();
      });
      app = await f.restart(initialLocation: '/sessions/codex/s1');
      final bar = find.byKey(const Key('session-detail-top-strip'));
      final tabs = find.byKey(const Key('open-session-tab-codex/s1'));
      await app.waitFor(bar);
      expect(f.tester.getRect(bar), const Rect.fromLTWH(0, 0, 390, 36));
      expect(f.tester.getTopLeft(tabs).dy, greaterThanOrEqualTo(36));
      final name = find.byKey(const Key('session-detail-context-label'));
      expect(
        f.tester.getRect(name).right,
        lessThanOrEqualTo(hole.left),
      );
      expect(
        f.tester.getRect(find.byKey(const Key('session-detail-find'))).left,
        greaterThanOrEqualTo(hole.right),
      );
      // It is the same bar: its menu changes the view of this session.
      await app.tapKey('session-detail-view-menu');
      await app.tapKey('session-detail-view-item-status');
      expect(
        find.descendant(
          of: bar,
          matching: find.byKey(const Key('session-detail-view-back')),
        ),
        findsOneWidget,
      );
      await app.tapKey('session-detail-view-back');

      await app.go(appearanceSettingsRoute);
      await app.toggle(fullScreen);
      expect(modes.last, hasLength(2));
      await app.go('/sessions/codex/s1');
      await app.waitFor(bar);
      expect(
        f.tester.getTopLeft(bar).dy,
        greaterThanOrEqualTo(f.tester.getBottomLeft(tabs).dy),
      );
    }, platform: TargetPlatform.android);
  });
}
