import 'package:cosyncing_client/src/platform/clock/app_clock.dart';
import 'package:cosyncing_client/src/platform/harmonyos/harmonyos.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// AppGallery decides eligibility, rollout, and whether an upgrade exists.
final harmonyUpdateAvailableProvider = FutureProvider<bool>((ref) async {
  final now = ref.read(appMonotonicClockProvider);
  final checkedAt = now();
  final listener = AppLifecycleListener(
    onResume: () {
      if (now() - checkedAt >= const Duration(minutes: 15)) {
        ref.invalidateSelf();
      }
    },
  );
  ref.onDispose(listener.dispose);
  final available = await harmonyServices.invokeMethod<bool>('checkAppUpdate');
  if (available == null) throw StateError('Missing AppGallery update status');
  return available;
});

/// Opens the system-owned install confirmation after explicit user action.
Future<void> showHarmonyUpdate() =>
    harmonyServices.invokeMethod<void>('showAppUpdate');
