import 'package:cosyncing_client/src/features/schedules/platform/device_time_zone_native.dart'
    if (dart.library.js_interop) 'package:cosyncing_client/src/features/schedules/platform/device_time_zone_web.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Resolves the device's current IANA time-zone identifier.
typedef DeviceTimeZoneResolver = Future<String?> Function();

/// Device zone for repeating schedules and today's usage comparison.
final deviceTimeZoneResolverProvider = Provider<DeviceTimeZoneResolver>((ref) {
  return readDeviceIanaTimeZone;
});
