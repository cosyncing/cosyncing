import 'dart:convert';

import 'package:cosyncing_client/src/local/app_database.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Which conversations are saved whole, and when.
enum ConversationSaving {
  /// Open, pinned and recent ones, on Wi-Fi while the device charges.
  charging,

  /// Open, pinned and recent ones, on Wi-Fi.
  wifi,

  /// Only the one on screen, on Wi-Fi.
  opened,

  /// None.
  nothing,
}

const int _megabyte = 1000 * 1000;

/// Room for saved conversations, as offered in the settings.
const List<int> conversationLimits = [
  100 * _megabyte,
  200 * _megabyte,
  500 * _megabyte,
  1000 * _megabyte,
  2000 * _megabyte,
];

/// What the reader chose about saved conversations.
@immutable
final class ConversationSavingSettings {
  /// Creates the choices.
  const ConversationSavingSettings({
    this.when = ConversationSaving.charging,
    this.limit = 500 * _megabyte,
  });

  /// Which conversations are saved, and when.
  final ConversationSaving when;

  /// Bytes they may take together.
  final int limit;

  /// These choices with some of them changed.
  ConversationSavingSettings copyWith({ConversationSaving? when, int? limit}) =>
      ConversationSavingSettings(
        when: when ?? this.when,
        limit: limit ?? this.limit,
      );
}

/// The choices before the reader made any.
final initialConversationSavingProvider = Provider<ConversationSavingSettings>(
  (_) => const ConversationSavingSettings(),
);

/// The reader's choices about saved conversations, kept on this device.
final conversationSavingSettingsProvider =
    AsyncNotifierProvider<
      ConversationSavingSettingsController,
      ConversationSavingSettings
    >(ConversationSavingSettingsController.new);

/// Reads and changes [ConversationSavingSettings].
class ConversationSavingSettingsController
    extends AsyncNotifier<ConversationSavingSettings> {
  static const _key = 'conversation_saving';

  @override
  Future<ConversationSavingSettings> build() async {
    final database = ref.watch(appDatabaseProvider);
    final initial = ref.watch(initialConversationSavingProvider);
    final row = await (database.select(
      database.appSettingRows,
    )..where((table) => table.key.equals(_key))).getSingleOrNull();
    if (row == null) return initial;
    try {
      final saved = jsonDecode(row.value) as Map<String, dynamic>;
      final limit = saved['limit'];
      return initial.copyWith(
        when: ConversationSaving.values.asNameMap()[saved['when']],
        limit: conversationLimits.contains(limit) ? limit as int : null,
      );
    } on Object {
      return initial;
    }
  }

  /// Changes the choices given and keeps the others.
  Future<void> change({ConversationSaving? when, int? limit}) async {
    final next = (await future).copyWith(when: when, limit: limit);
    state = AsyncData(next);
    final database = ref.read(appDatabaseProvider);
    await database
        .into(database.appSettingRows)
        .insertOnConflictUpdate(
          AppSettingRowsCompanion.insert(
            key: _key,
            value: jsonEncode({'when': next.when.name, 'limit': next.limit}),
            updatedAt: DateTime.now(),
          ),
        );
  }
}
