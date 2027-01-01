import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/app/router/app_routes.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/features/settings/controller/debug_views_controller.dart';
import 'package:cosyncing_client/src/features/settings/view/settings_common.dart';
import 'package:cosyncing_client/src/features/voice/controller/read_aloud_rate_controller.dart';
import 'package:cosyncing_client/src/platform/update/desktop_client_update_provider.dart';
import 'package:cosyncing_client/src/platform/update/native_client_update.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

/// Settings → General: what belongs to no other category.
///
/// Scheduled sends and Transfers are queue managers rather than preferences,
/// so they have no natural home among the setting categories; they are grouped
/// here as ongoing activity rather than dropped from Settings entirely.
class GeneralSettingsPage extends ConsumerWidget {
  /// Creates the general settings category page.
  const GeneralSettingsPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final showDebugViews =
        ref.watch(debugViewsControllerProvider).value ?? false;
    final readAloudRate = ref.watch(readAloudRateControllerProvider);

    return Scaffold(
      appBar: AppBar(title: Text(l10n.settingsCategoryGeneralTitle)),
      body: SettingsPageBody(
        children: [
          SettingsLinkGroup(
            tiles: [
              SettingsLinkTile(
                tileKey: const Key('settings-general-updates'),
                icon: StrokeGlyph.download,
                title: l10n.updatesTitle,
                subtitle: ref.watch(clientIsWebProvider)
                    ? l10n.updatesServersSubtitle
                    : l10n.updatesSubtitle,
                showAttentionDot: ref.watch(
                  nativeClientUpdateAvailableProvider,
                ),
                onTap: () => context.push(updatesRoute),
              ),
            ],
          ),
          const SizedBox(height: 16),
          SettingsLinkGroup(
            tiles: [
              SettingsLinkTile(
                tileKey: const Key('settings-storage'),
                icon: StrokeGlyph.storage,
                title: l10n.storageTitle,
                subtitle: l10n.storageSubtitle,
                onTap: () => context.push(storageSettingsRoute),
              ),
              SettingsLinkTile(
                tileKey: const Key('settings-keyboard-shortcuts'),
                icon: StrokeGlyph.keyboard,
                title: l10n.keyboardShortcutsTitle,
                subtitle: l10n.settingsKeyboardShortcutsSubtitle,
                onTap: () => context.push(keyboardShortcutsRoute),
              ),
            ],
          ),
          const SizedBox(height: 16),
          SettingsLinkGroup(
            title: l10n.settingsGroupActivity,
            tiles: [
              SettingsLinkTile(
                tileKey: const Key('settings-scheduled-sends'),
                icon: StrokeGlyph.calendar,
                title: l10n.settingsScheduledSendsTitle,
                subtitle: l10n.settingsScheduledSendsSubtitle,
                onTap: () => context.push(scheduledSendsRoute),
              ),
              SettingsLinkTile(
                icon: StrokeGlyph.transfers,
                title: l10n.settingsTransfersTitle,
                subtitle: l10n.settingsTransfersSubtitle,
                onTap: () => context.push(transfersRoute),
              ),
            ],
          ),
          const SizedBox(height: 16),
          SettingsRow(
            stackTrailing: true,
            key: const Key('settings-read-aloud-rate'),
            leading: const StrokeIcon(StrokeGlyph.speak, size: 20),
            title: Text(l10n.readAloudSpeed),
            subtitle: Text(l10n.settingsReadAloudSpeedSubtitle),
            trailing: SettingsSelect<double>(
              key: const Key('settings-read-aloud-rate-menu'),
              value: readAloudRate.value ?? kDefaultReadAloudRate,
              onChanged: readAloudRate.isLoading
                  ? null
                  : (rate) {
                      ref
                          .read(readAloudRateControllerProvider.notifier)
                          .setRate(rate);
                    },
              options: [
                for (final rate in kReadAloudRates)
                  SettingsSelectOption(
                    value: rate,
                    label: formatReadAloudRate(rate),
                  ),
              ],
            ),
          ),
          const SizedBox(height: 16),
          SettingsSwitchRow(
            tileKey: const Key('settings-show-debug-views'),
            value: showDebugViews,
            onChanged: (value) => ref
                .read(debugViewsControllerProvider.notifier)
                .setShowDebugViews(value: value),
            title: l10n.settingsShowDebugViewsTitle,
            subtitle: l10n.settingsShowDebugViewsSubtitle,
          ),
        ],
      ),
    );
  }
}
