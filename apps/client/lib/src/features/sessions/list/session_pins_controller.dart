import 'dart:convert';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/local/app_database.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Device fallback for one exact server, including the profile incarnation.
final class DevicePins {
  /// Uses the existing settings store.
  DevicePins(this._db, RosterSource source)
    : _key = 'roster_pins_v1:${source.storageKey}';

  final AppDatabase _db;
  final String _key;

  /// Loads only pins that have not yet moved to the server.
  Future<List<RosterPin>?> read() async {
    try {
      final row = await (_db.select(
        _db.appSettingRows,
      )..where((t) => t.key.equals(_key))).getSingleOrNull();
      if (row == null) return const [];
      return [
        for (final item in jsonDecode(row.value) as List<dynamic>)
          RosterPin.fromJson(item as Map<String, dynamic>),
      ];
    } on Object {
      // A broken preference must not take down the roster or be overwritten.
      return null;
    }
  }

  /// An empty list removes the local copy.
  Future<void> save(List<RosterPin> items) async {
    if (items.isEmpty) {
      await (_db.delete(
        _db.appSettingRows,
      )..where((t) => t.key.equals(_key))).go();
      return;
    }
    await _db
        .into(_db.appSettingRows)
        .insertOnConflictUpdate(
          AppSettingRowsCompanion.insert(
            key: _key,
            value: jsonEncode(items),
            updatedAt: DateTime.now(),
          ),
        );
  }
}

/// A migration that could not be committed leaves the device pins intact.
final pinMigrationFailureProvider = StateProvider<RosterSource?>((_) => null);

/// Null until this source has supplied a usable pin list.
final sessionPinsProvider =
    NotifierProvider<SessionPinsController, RosterPins?>(
      SessionPinsController.new,
    );

/// Keeps edits bound to the list that was on screen when the menu opened.
class SessionPinsController extends Notifier<RosterPins?> {
  RosterSource? _source;
  bool _shared = false;
  bool _saving = false;
  bool _reading = false;
  int _generation = 0;

  @override
  RosterPins? build() {
    _source = ref.watch(activeBrokerProfileProvider.select(RosterSource.of));
    _shared = _saving = _reading = false;
    ref.onDispose(() => _generation++);
    return null;
  }

  /// A legacy server needs an all-time query to keep device pins in view.
  bool get needsArchive =>
      !_shared && (state?.items.any((pin) => pin.tool != null) ?? false);

  /// Refresh alongside the list, including when the delta feed replaces GET.
  Future<void> refresh({List<RosterPin>? deviceItems}) async {
    final source = _source;
    if (source == null || _saving || _reading) return;
    final local = deviceItems ?? (_shared ? null : state?.items);
    if (deviceItems == null && !_shared && (local == null || local.isEmpty)) {
      return;
    }
    final generation = _generation;
    _reading = true;
    try {
      final client = await ref.read(brokerClientProvider.future);
      if (generation != _generation || client == null) return;
      final shared = _shared || (await client.getBrokerHealth()).supportsPins;
      if (generation != _generation) return;
      var next = shared ? await client.getPins() : RosterPins(0, local!);
      if (generation != _generation) return;
      if (shared && local != null && local.isNotEmpty) {
        final device = DevicePins(ref.read(appDatabaseProvider), source);
        final merged = {...next.items, ...local}.toList();
        _saving = true;
        try {
          if (merged.length > next.items.length) {
            next = await client.replacePins(next.revision, merged);
          }
          if (generation != _generation) return;
          await device.save(const []);
          if (generation != _generation) return;
          ref.read(pinMigrationFailureProvider.notifier).state = null;
        } on Object {
          if (generation != _generation) return;
          state ??= RosterPins(0, local);
          ref.read(pinMigrationFailureProvider.notifier).state = source;
          return;
        } finally {
          if (generation == _generation) _saving = false;
        }
      }
      if (generation != _generation) return;
      _shared = shared;
      if (state?.revision != next.revision ||
          !listEquals(state?.items, next.items)) {
        state = next;
      }
    } on Object {
      // Keep any existing device pins available through a failed read.
      if (generation == _generation && local != null && local.isNotEmpty) {
        state ??= RosterPins(0, local);
      }
    } finally {
      if (generation == _generation) _reading = false;
    }
  }

  /// Optimistically publishes one change and rolls back on failure or conflict.
  Future<bool> replace(RosterPins before, List<RosterPin> items) async {
    final source = _source;
    if (source == null ||
        !identical(before, state) ||
        _saving ||
        items.length > 200) {
      return false;
    }
    final generation = ++_generation;
    _reading = false;
    _saving = true;
    state = RosterPins(before.revision, items);
    try {
      if (_shared) {
        final client = await ref.read(brokerClientProvider.future);
        if (generation != _generation) return false;
        if (client == null) {
          state = before;
          return false;
        }
        final saved = await client.replacePins(before.revision, items);
        if (generation == _generation) state = saved;
      } else {
        await DevicePins(ref.read(appDatabaseProvider), source).save(items);
      }
      return true;
    } on Object {
      if (generation == _generation) state = before;
      return false;
    } finally {
      if (generation == _generation) _saving = false;
    }
  }
}
