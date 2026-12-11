import 'dart:async';
import 'dart:convert';
import 'dart:developer' as developer;

import 'package:cosyncing_client/src/local/app_database.dart';
import 'package:drift/drift.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:meta/meta.dart';

/// Settings-table prefix; the next `:`-delimited segment is the
/// percent-encoded broker scope key, so profile deletion purges these rows.
const String htmlDocumentStorageSettingKeyPrefix = 'html_document_storage_v1:';

/// Documents retained per broker scope, least recently written evicted first.
const int maxStoredHtmlDocumentsPerScope = 64;

/// The `localStorage` one interactive HTML document sees.
///
/// Equal bindings name the same document, so a rebuild that recreates one does
/// not reload the page.
abstract interface class HtmlDocumentStorage {
  /// The newest snapshot, including one still being written.
  Future<Map<String, String>> load();

  /// Replaces the snapshot. Writes are coalesced, never reordered.
  ///
  /// Completes once this snapshot or a newer one has been written; never
  /// fails, since the page keeps its in-memory copy either way.
  Future<void> save(Map<String, String> items);
}

/// Device-local storage for interactive HTML documents, in the settings table.
final class HtmlDocumentStorageStore {
  /// Creates the store over [database].
  HtmlDocumentStorageStore(this.database);

  /// App-local durable database.
  final AppDatabase database;

  // Newest snapshot per row not yet durably written; reads prefer it.
  final Map<String, Map<String, String>> _pending = {};
  // At most one writer per row; it drains to the newest pending snapshot.
  final Map<String, Future<void>> _drains = {};
  // Rows already counted against their scope's retention bound in this run.
  final Set<String> _retained = {};

  /// The storage for [document] under broker [scope], or null without one:
  /// such a document keeps its storage in memory for its own lifetime.
  HtmlDocumentStorage? forDocument({
    required String? scope,
    required String document,
  }) => scope == null || scope.isEmpty ? null : _Binding(this, scope, document);

  static String _scopePrefix(String scope) =>
      '$htmlDocumentStorageSettingKeyPrefix${Uri.encodeComponent(scope)}:';

  Future<Map<String, String>> _load(String settingKey) async {
    final pending = _pending[settingKey];
    if (pending != null) return pending;
    final row = await (database.select(
      database.appSettingRows,
    )..where((r) => r.key.equals(settingKey))).getSingleOrNull();
    if (row == null) return const {};
    try {
      final decoded = jsonDecode(row.value);
      if (decoded is! Map) return const {};
      return Map.unmodifiable({
        for (final MapEntry(:key, :value) in decoded.entries)
          if (key is String && value is String) key: value,
      });
    } on FormatException {
      return const {};
    }
  }

  Future<void> _save(String scope, String key, Map<String, String> items) {
    _pending[key] = items;
    return _drains[key] ??= _drain(scope, key);
  }

  Future<void> _drain(String scope, String key) async {
    try {
      while (true) {
        final items = _pending[key]!;
        try {
          await _write(scope, key, items);
        } on Object catch (error) {
          // The page keeps its in-memory copy; its next change retries.
          developer.log(
            'HTML document storage write failed',
            name: 'cosyncing.html_storage',
            error: error,
          );
          if (identical(_pending[key], items)) _pending.remove(key);
          return;
        }
        if (identical(_pending[key], items)) {
          _pending.remove(key);
          return;
        }
      }
    } finally {
      // Synchronous with the last check: a later save starts a new drain.
      // The removed future is this drain's own.
      unawaited(_drains.remove(key));
    }
  }

  Future<void> _write(
    String scope,
    String key,
    Map<String, String> items,
  ) async {
    if (items.isEmpty) {
      // A cleared page leaves nothing behind.
      await (database.delete(
        database.appSettingRows,
      )..where((r) => r.key.equals(key))).go();
      _retained.remove(key);
      return;
    }
    await database
        .into(database.appSettingRows)
        .insertOnConflictUpdate(
          AppSettingRowsCompanion.insert(
            key: key,
            value: jsonEncode(items),
            updatedAt: DateTime.now(),
          ),
        );
    if (_retained.add(key)) await _evict(scope, key);
  }

  /// Keeps the [maxStoredHtmlDocumentsPerScope] most recently written rows.
  Future<void> _evict(String scope, String keep) async {
    final prefix = _scopePrefix(scope);
    // The scope is percent-encoded, so `:` + 1 (`;`) bounds the prefix range
    // exactly; LIKE would treat `_` in the scope as a wildcard.
    final end = '${prefix.substring(0, prefix.length - 1)};';
    final keyColumn = database.appSettingRows.key;
    final updatedColumn = database.appSettingRows.updatedAt;
    final rows =
        await (database.selectOnly(database.appSettingRows)
              ..addColumns([keyColumn])
              ..where(
                keyColumn.isBiggerOrEqualValue(prefix) &
                    keyColumn.isSmallerThanValue(end),
              )
              ..orderBy([OrderingTerm.desc(updatedColumn)]))
            .map((row) => row.read(keyColumn)!)
            .get();
    final doomed = [
      for (final key in rows.skip(maxStoredHtmlDocumentsPerScope))
        if (key != keep) key,
    ];
    if (doomed.isEmpty) return;
    await (database.delete(
      database.appSettingRows,
    )..where((r) => r.key.isIn(doomed))).go();
    _retained.removeAll(doomed);
  }
}

@immutable
final class _Binding implements HtmlDocumentStorage {
  _Binding(this.store, this.scope, String document)
    : key =
          '${HtmlDocumentStorageStore._scopePrefix(scope)}'
          '${base64Url.encode(utf8.encode(document))}';

  final HtmlDocumentStorageStore store;
  final String scope;
  final String key;

  @override
  Future<Map<String, String>> load() => store._load(key);

  @override
  Future<void> save(Map<String, String> items) =>
      store._save(scope, key, items);

  @override
  bool operator ==(Object other) =>
      other is _Binding && identical(other.store, store) && other.key == key;

  @override
  int get hashCode => Object.hash(identityHashCode(store), key);
}

/// Provider for interactive HTML document storage.
final htmlDocumentStorageStoreProvider = Provider<HtmlDocumentStorageStore>(
  (ref) => HtmlDocumentStorageStore(ref.watch(appDatabaseProvider)),
);
