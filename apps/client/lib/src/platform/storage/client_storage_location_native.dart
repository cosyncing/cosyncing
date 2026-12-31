import 'dart:io';

import 'package:cosyncing_client/src/features/pairing/data/installer_pairing_handoff.dart';
import 'package:cosyncing_client/src/platform/storage/macos_sandbox_migration.dart';
import 'package:drift_flutter/drift_flutter.dart';
import 'package:path_provider/path_provider.dart';

Future<ClientStorageLocation>? _macos;

/// Settles where this launch keeps its data before anything opens it. On
/// macOS that includes the one-time move out of the retired sandbox
/// container; every other platform is unchanged.
Future<void> prepareClientStorage() async {
  if (Platform.isMacOS) await _macosLocation();
}

/// The database's native location: Application Support on macOS (after the
/// move), drift's default everywhere else.
DriftNativeOptions? clientDatabaseOptions() => Platform.isMacOS
    ? DriftNativeOptions(
        databaseDirectory: () async =>
            (await _macosLocation()).databaseDirectory,
      )
    : null;

/// Saved conversations can always be read again from their server. The cache
/// folder keeps them out of device backups, which have small limits.
DriftNativeOptions? conversationDatabaseOptions() => const DriftNativeOptions(
  databaseDirectory: getApplicationCacheDirectory,
);

Future<ClientStorageLocation> _macosLocation() => _macos ??= () async {
  final environment = Platform.environment;
  final home = environment['HOME'];
  if (environment.containsKey('APP_SANDBOX_CONTAINER_ID') || home == null) {
    // A sandboxed build keeps the layout it always had.
    return ClientStorageLocation(
      (await getApplicationDocumentsDirectory()).path,
    );
  }
  return MacosSandboxMigration(
    home: home,
    support: (await getApplicationSupportDirectory()).path,
    handoffPath: installerPairingHandoffPath(environment),
  ).run();
}();
