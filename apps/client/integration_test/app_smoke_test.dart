import 'dart:io';

import 'package:cosyncing_client/src/app/app.dart';
import 'package:cosyncing_client/src/design/window_size_class.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/sessions.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/sessions_workspace.dart';
import 'package:cosyncing_client/src/local/app_database.dart';
import 'package:cosyncing_client/src/platform/harmonyos/credential_backend.dart';
import 'package:cosyncing_client/src/platform/harmonyos/harmonyos.dart';
import 'package:drift_flutter/drift_flutter.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path_provider/path_provider.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  if (!kIsWeb && Platform.operatingSystem == 'ohos') {
    if (const bool.fromEnvironment('COSYNCING_HARMONY_PUSH_PROBE')) {
      testWidgets('HarmonyOS can obtain a token on a provisioned test device', (
        tester,
      ) async {
        const channel = MethodChannel('com.cosyncing.client/push');
        expect(await channel.invokeMethod<bool>('probeToken'), isTrue);
      });
    }

    testWidgets('HarmonyOS reopens the device vault and production schema', (
      tester,
    ) async {
      expect(isHarmonyDevice, isTrue);
      final temp = await (await getTemporaryDirectory()).createTemp(
        'cosyncing-',
      );
      addTearDown(() => temp.delete(recursive: true));
      final settings = DriftNativeOptions(databaseDirectory: () async => temp);
      final db = AppDatabase.defaults(native: settings);
      try {
        await db.customStatement('CREATE TABLE device_probe (value TEXT)');
        await db.customStatement("INSERT INTO device_probe VALUES ('saved')");
      } finally {
        await db.close();
      }
      final reopened = AppDatabase.defaults(native: settings);
      try {
        final row = await reopened
            .customSelect('SELECT value FROM device_probe')
            .getSingle();
        expect(row.read<String>('value'), 'saved');
        final schema = await reopened
            .customSelect('PRAGMA user_version')
            .getSingle();
        expect(schema.read<int>('user_version'), reopened.schemaVersion);
      } finally {
        await reopened.close();
      }
      final first = ProviderContainer();
      addTearDown(first.dispose);
      final second = ProviderContainer();
      addTearDown(second.dispose);
      final name = 'device-probe:${temp.path}';
      final value = 'credential-record-' * 256;
      final store = first.read(deviceCredentialBackendProvider);
      final fresh = second.read(deviceCredentialBackendProvider);
      try {
        await store.write(name, value);
        expect(await fresh.read(name), value);
      } finally {
        await fresh.delete(name);
      }
      expect(await store.read(name), isNull);
    });
  }

  testWidgets('app shell renders on device', (tester) async {
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          activeBrokerProfileHydrationProvider.overrideWith((_) async {}),
          sessionListRepositoryProvider.overrideWith(
            (_) async => InMemorySessionListRepository(),
          ),
        ],
        child: const App(),
      ),
    );

    await tester.pumpAndSettle();

    expect(find.byType(App), findsOneWidget);
    expect(find.byType(MaterialApp), findsOneWidget);

    // The Sessions destination is width-adaptive: Expanded (>=840dp) shows the
    // two-pane SessionsWorkspace, which has no AppBar; Compact/Medium show the
    // single-pane SessionsPage with an AppBar titled "Sessions". Assert the
    // layout that matches this device's logical width.
    final logicalWidth =
        tester.view.physicalSize.width / tester.view.devicePixelRatio;
    if (WindowSizeClass.fromWidth(logicalWidth).showListDetail) {
      expect(find.byType(SessionsWorkspace), findsOneWidget);
    } else {
      expect(
        find.descendant(
          of: find.byType(AppBar),
          matching: find.text('Sessions'),
        ),
        findsOneWidget,
      );
    }
  });
}
