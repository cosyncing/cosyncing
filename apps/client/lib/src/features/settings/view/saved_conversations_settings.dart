import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/features/sessions/archive/conversation_archive.dart';
import 'package:cosyncing_client/src/features/sessions/archive/conversation_saving_settings.dart';
import 'package:cosyncing_client/src/features/settings/view/settings_common.dart';
import 'package:cosyncing_client/src/features/storage/data/device_storage_service.dart';
import 'package:cosyncing_client/src/formatting/file_size.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Which conversations are kept whole on this device, and how much room they
/// may take.
class SavedConversationsSettings extends ConsumerWidget {
  /// Creates the section.
  const SavedConversationsSettings({
    required this.usage,
    required this.onCleared,
    super.key,
  });

  /// What they take now, or null while it is measured.
  final DeviceStorageCategory? usage;

  /// Called after they were cleared.
  final VoidCallback onCleared;

  Future<void> _clear(BuildContext context, WidgetRef ref) async {
    final l10n = AppLocalizations.of(context);
    final messenger = ScaffoldMessenger.of(context);
    String text;
    try {
      await ref.read(conversationArchiveProvider)?.clear();
      text = l10n.savedConversationsCleared;
    } on Object {
      text = l10n.sessionAllCacheClearFailed;
    }
    messenger.showSnackBar(SnackBar(content: Text(text)));
    onCleared();
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final settings =
        ref.watch(conversationSavingSettingsProvider).valueOrNull ??
        ref.watch<ConversationSavingSettings>(
          initialConversationSavingProvider,
        );
    final controller = ref.read(conversationSavingSettingsProvider.notifier);
    final usage = this.usage;
    return SettingsSection(
      title: l10n.savedConversationsTitle,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (usage != null)
            Text(
              usage.bytes == null
                  ? l10n.storageUnavailable
                  : l10n.savedConversationsUsage(
                      formatFileSize(l10n, usage.bytes!),
                      usage.count,
                    ),
            ),
          Text(
            l10n.savedConversationsHelp,
            style: Theme.of(context).textTheme.bodySmall,
          ),
          SettingsRow(
            stackTrailing: true,
            title: Text(l10n.savedConversationsWhen),
            subtitle: Text(l10n.savedConversationsWhenHelp),
            trailing: SettingsSelect<ConversationSaving>(
              key: const Key('saved-conversations-when'),
              value: settings.when,
              options: [
                SettingsSelectOption(
                  value: ConversationSaving.charging,
                  label: l10n.savedConversationsCharging,
                ),
                SettingsSelectOption(
                  value: ConversationSaving.wifi,
                  label: l10n.savedConversationsWifi,
                ),
                SettingsSelectOption(
                  value: ConversationSaving.opened,
                  label: l10n.savedConversationsOpened,
                ),
                SettingsSelectOption(
                  value: ConversationSaving.nothing,
                  label: l10n.savedConversationsNothing,
                ),
              ],
              onChanged: (when) => controller.change(when: when),
            ),
          ),
          SettingsRow(
            stackTrailing: true,
            title: Text(l10n.savedConversationsRoom),
            subtitle: Text(l10n.savedConversationsRoomHelp),
            trailing: SettingsSelect<int>(
              key: const Key('saved-conversations-room'),
              value: settings.limit,
              options: [
                for (final limit in conversationLimits)
                  SettingsSelectOption(
                    value: limit,
                    label: formatFileSize(l10n, limit),
                  ),
              ],
              onChanged: (limit) => controller.change(limit: limit),
            ),
          ),
          TextButton(
            key: const Key('saved-conversations-clear'),
            onPressed: usage?.count == 0 ? null : () => _clear(context, ref),
            child: Text(l10n.savedConversationsClear),
          ),
        ],
      ),
    );
  }
}
