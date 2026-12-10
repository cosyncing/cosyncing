import 'package:cosyncing_client/src/platform/update/local_desktop_updater.dart';
import 'package:cosyncing_client/src/platform/update/stable_release_manifest.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Local same-user helper, independent of the active server or its connection.
/// A downloaded copy reads the same signed manifest as every other check.
final localDesktopUpdaterProvider = Provider<LocalDesktopUpdater>(
  (ref) => createLocalDesktopUpdater(
    fetchManifest: () => ref.read(stableReleaseManifestFetcherProvider)(),
    dio: ref.read(stableReleaseDioProvider),
    sources: ref.read(stableReleaseSourcesProvider),
  ),
);
