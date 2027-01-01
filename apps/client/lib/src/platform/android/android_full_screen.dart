import 'dart:async';
import 'dart:math' as math;
import 'dart:ui' show DisplayFeatureType;

import 'package:broker_client_flutter/broker_client_flutter.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_notification_hooks.dart';
import 'package:cosyncing_client/src/local/app_database.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// App setting: whether the app hides the phone's own bars.
const String androidFullScreenSettingKey = 'android_full_screen';

/// Where the app can hide the clock and the buttons: Android.
bool get androidFullScreenSupported =>
    !kIsWeb && defaultTargetPlatform == TargetPlatform.android;

/// Whether the app fills the whole screen. Off until the user switches it on.
final androidFullScreenControllerProvider =
    AsyncNotifierProvider<AndroidFullScreenController, bool>(
      AndroidFullScreenController.new,
    );

/// Loads and persists the full-screen choice.
class AndroidFullScreenController extends AsyncNotifier<bool> {
  AppDatabase get _database => ref.read(appDatabaseProvider);

  @override
  Future<bool> build() async {
    final database = _database;
    final row =
        await (database.select(database.appSettingRows)..where(
              (table) => table.key.equals(androidFullScreenSettingKey),
            ))
            .getSingleOrNull();
    return row?.value == 'true';
  }

  /// Persists [enabled]; the runtime hides or shows the bars.
  Future<void> setEnabled({required bool enabled}) async {
    state = AsyncValue.data(enabled);
    final database = _database;
    await database
        .into(database.appSettingRows)
        .insertOnConflictUpdate(
          AppSettingRowsCompanion.insert(
            key: androidFullScreenSettingKey,
            value: enabled.toString(),
            updatedAt: DateTime.now(),
          ),
        );
  }
}

const _window = MethodChannel('com.cosyncing.client/full_screen');

/// Root-app trigger that hides the phone's bars while the choice is on.
///
/// The app can outlive its window, and a new one starts with its bars shown,
/// so the choice is applied again whenever the app comes to the front.
final androidFullScreenRuntimeProvider = Provider<void>((ref) {
  if (!androidFullScreenSupported) return;
  final enabled = ref.watch(androidFullScreenControllerProvider).valueOrNull;
  // Nothing to take back for someone who never had it on.
  if (enabled != true) return;
  void apply({required bool on}) {
    // Without this Android leaves the strip beside a camera hole black.
    unawaited(
      _window
          .invokeMethod<void>('useCutout', on)
          .then<void>((_) {}, onError: (Object _) {}),
    );
    unawaited(
      on
          ? SystemChrome.setEnabledSystemUIMode(SystemUiMode.immersiveSticky)
          : SystemChrome.setEnabledSystemUIMode(
              SystemUiMode.manual,
              overlays: SystemUiOverlay.values,
            ),
    );
  }

  apply(on: true);
  final subscription = ref
      .watch(sessionNotificationLifecycleMonitorProvider)
      .stateChanges
      .listen((state) {
        if (state == BrokerAppLifecycleState.resumed) apply(on: true);
      });
  ref.onDispose(() {
    unawaited(subscription.cancel());
    apply(on: false);
  });
});

/// The strip at the top of a full screen that a camera hole keeps from the
/// page, and where in it the hole is.
typedef CameraStrip = ({double height, Rect hole});

/// The [CameraStrip] of this window, or null where no hole takes room.
CameraStrip? cameraStripOf(BuildContext context) {
  final height = MediaQuery.paddingOf(context).top;
  if (height <= 0) return null;
  for (final feature in MediaQuery.displayFeaturesOf(context)) {
    final hole = feature.bounds;
    if (feature.type == DisplayFeatureType.cutout &&
        hole.top <= 0 &&
        hole.width > 0 &&
        hole.bottom <= height + 1) {
      return (height: math.max(36, height), hole: hole);
    }
  }
  return null;
}
