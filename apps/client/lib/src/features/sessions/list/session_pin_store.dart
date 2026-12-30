import 'dart:convert';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/local/app_database.dart';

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
