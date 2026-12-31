import 'dart:async';

import 'package:battery_plus/battery_plus.dart';
import 'package:connectivity_plus/connectivity_plus.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Whether the device is on Wi-Fi or a cable, and whether it runs on power.
typedef UnmeteredPower = ({bool wifi, bool charging});

/// Follows network and power while something listens. A computer without a
/// battery counts as charging, a platform that tells nothing as neither.
final AutoDisposeStreamProvider<UnmeteredPower> unmeteredPowerProvider =
    StreamProvider.autoDispose<UnmeteredPower>((ref) async* {
      final connectivity = Connectivity();
      final battery = Battery();
      var network = const <ConnectivityResult>[];
      BatteryState? power;
      UnmeteredPower current() => (
        wifi:
            network.contains(ConnectivityResult.wifi) ||
            network.contains(ConnectivityResult.ethernet),
        charging: power != null && power != BatteryState.discharging,
      );
      try {
        network = await connectivity.checkConnectivity();
        power = await battery.batteryState;
      } on Object {
        yield (wifi: false, charging: false);
        return;
      }
      final changes = StreamController<UnmeteredPower>()..add(current());
      final subscriptions = [
        connectivity.onConnectivityChanged.listen((value) {
          network = value;
          changes.add(current());
        }, onError: (_) {}),
        battery.onBatteryStateChanged.listen((value) {
          power = value;
          changes.add(current());
        }, onError: (_) {}),
      ];
      ref.onDispose(() {
        for (final subscription in subscriptions) {
          unawaited(subscription.cancel());
        }
        unawaited(changes.close());
      });
      yield* changes.stream;
    });
