import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/app/router/app_routes.dart';
import 'package:cosyncing_client/src/platform/android/android_background_connection.dart';
import 'package:cosyncing_client/src/platform/android/android_full_screen.dart';
import 'package:cosyncing_client/src/platform/desktop/desktop_keep_running.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// The categories of the Settings hub, in its order.
enum SettingsCategory {
  /// Appearance, conversation, session visibility and indicators.
  display,

  /// What notifies and how.
  notifications,

  /// Saved servers and what they allow.
  broker,

  /// Agents and their limits.
  agents,

  /// The usage report.
  usage,

  /// Updates, storage, shortcuts and the rest.
  general,
}

/// One setting the search can lead to.
typedef SettingsPlace = ({
  SettingsCategory category,

  /// The setting's label, exactly as its page shows it.
  String title,

  /// Its explanation and other words it should be found by.
  String also,

  /// Its own page, when it has one.
  String? route,
});

/// The label of the setting a search led to. The page that shows it scrolls
/// there and clears this.
final settingsSearchTargetProvider = StateProvider<String?>((_) => null);

/// The settings whose label, explanation or category has every word of
/// [query], in the order of the hub.
List<SettingsPlace> findSettings(
  AppLocalizations l10n,
  String query, {
  required Map<SettingsCategory, String> names,
}) {
  final words = query.toLowerCase().split(RegExp(r'\s+'))
    ..removeWhere((word) => word.isEmpty);
  if (words.isEmpty) return const [];
  return [
    for (final place in _places(l10n))
      if ('${place.title} ${place.also} ${names[place.category]}'.toLowerCase()
          case final text when words.every(text.contains))
        place,
  ];
}

List<SettingsPlace> _places(AppLocalizations l10n) {
  SettingsPlace at(
    SettingsCategory category,
    String title, [
    String also = '',
    String? route,
  ]) => (category: category, title: title, also: also, route: route);
  const display = SettingsCategory.display;
  const notifications = SettingsCategory.notifications;
  const broker = SettingsCategory.broker;
  const agents = SettingsCategory.agents;
  const general = SettingsCategory.general;
  return [
    at(
      display,
      l10n.themeModeLabel,
      '${l10n.themeModeLight} ${l10n.themeModeDark}',
    ),
    at(display, l10n.textSizeLabel),
    at(display, l10n.densityLabel),
    // Findable by its name in every language, for whoever cannot read this one.
    at(display, l10n.languageLabel, 'Language 语言 言語 언어 Idioma'),
    if (androidFullScreenSupported)
      at(display, l10n.fullScreenLabel, l10n.fullScreenHint),
    at(display, l10n.settingsEnhancementMessageText),
    at(display, l10n.settingsEnhancementMessageSpacing),
    at(
      display,
      l10n.settingsEnhancementReadingWidth,
      l10n.settingsEnhancementReadingWidthHint,
    ),
    at(display, l10n.toolsHideDefault, l10n.toolsHideDefaultHint),
    at(display, l10n.toolsAssistantMessages),
    at(display, l10n.toolsDetails),
    at(
      display,
      l10n.settingsShowBackgroundSessionsTitle,
      l10n.settingsShowBackgroundSessionsSubtitle,
    ),
    at(
      display,
      l10n.settingsShowVscodeSessionsTitle,
      l10n.settingsShowVscodeSessionsSubtitle,
    ),
    at(
      display,
      l10n.settingsEnhancementIndicators,
      '${l10n.settingsEnhancementIndicatorsHint} '
      '${l10n.settingsEnhancementWorking} '
      '${l10n.settingsEnhancementReadyReview} '
      '${l10n.settingsEnhancementNeedsInput}',
    ),
    at(
      notifications,
      l10n.settingsSystemNotificationsTitle,
      l10n.settingsSystemNotificationsSubtitle,
    ),
    if (desktopKeepRunningSupported)
      at(notifications, l10n.desktopKeepRunningTitle),
    if (androidBackgroundConnectionSupported)
      at(
        notifications,
        l10n.androidBackgroundConnectionTitle,
        l10n.androidBackgroundConnectionSubtitle,
      ),
    for (final (name, description) in [
      (
        l10n.notificationTypeNamePermissionRequests,
        l10n.notificationTypeDescriptionPermissionRequests,
      ),
      (
        l10n.notificationTypeNameQuestions,
        l10n.notificationTypeDescriptionQuestions,
      ),
      (
        l10n.notificationTypeNameTurnFinished,
        l10n.notificationTypeDescriptionTurnFinished,
      ),
      (
        l10n.notificationTypeNameGoalFinished,
        l10n.notificationTypeDescriptionGoalFinished,
      ),
      (
        l10n.notificationTypeNameTurnFailed,
        l10n.notificationTypeDescriptionTurnFailed,
      ),
      (
        l10n.notificationTypeNameScheduledSendFailed,
        l10n.notificationTypeDescriptionScheduledSendFailed,
      ),
      (
        l10n.notificationTypeNameSecurityAlerts,
        l10n.notificationTypeDescriptionSecurityAlerts,
      ),
      (
        l10n.notificationTypeNameDevicePaired,
        l10n.notificationTypeDescriptionDevicePaired,
      ),
      (
        l10n.notificationTypeNameServerProblems,
        l10n.notificationTypeDescriptionServerProblems,
      ),
      (
        l10n.notificationTypeNameRuntimeUpdates,
        l10n.notificationTypeDescriptionRuntimeUpdates,
      ),
      (
        l10n.notificationTypeNameUsageMilestone,
        l10n.notificationTypeDescriptionUsageMilestone,
      ),
      (
        l10n.notificationTypeNameUsageQuota,
        l10n.notificationTypeDescriptionUsageQuota,
      ),
    ])
      at(notifications, name, description),
    at(notifications, l10n.settingsSectionAttentionDelivery),
    at(broker, l10n.savedServers),
    at(
      broker,
      l10n.settingsBrokerAndUpdateSection,
      l10n.settingsBrokerHealthTitle,
    ),
    at(
      broker,
      l10n.settingsWorkspaceBrowsingTitle,
      l10n.settingsWorkspaceBrowsingSection,
    ),
    at(agents, l10n.settingsManagedAgentRuntimesTitle),
    at(
      agents,
      l10n.settingsAutomaticUpdatePolicyLabel,
      l10n.settingsAutomaticUpdatePolicyHint,
    ),
    at(
      agents,
      l10n.settingsQuotaWarningsTitle,
      l10n.settingsQuotaWarningsSubtitle,
    ),
    at(
      SettingsCategory.usage,
      l10n.usageHubTileTitle,
      l10n.usageHubTileSubtitle,
    ),
    at(general, l10n.updatesTitle, l10n.updatesSubtitle, updatesRoute),
    at(general, l10n.storageTitle, l10n.storageSubtitle, storageSettingsRoute),
    if (!kIsWeb)
      at(
        general,
        l10n.savedConversationsTitle,
        l10n.savedConversationsHelp,
        storageSettingsRoute,
      ),
    at(
      general,
      l10n.sessionClearAllCache,
      l10n.sessionClearAllCacheDescription,
      storageSettingsRoute,
    ),
    at(
      general,
      l10n.keyboardShortcutsTitle,
      l10n.settingsKeyboardShortcutsSubtitle,
      keyboardShortcutsRoute,
    ),
    at(
      general,
      l10n.settingsScheduledSendsTitle,
      l10n.settingsScheduledSendsSubtitle,
      scheduledSendsRoute,
    ),
    at(
      general,
      l10n.settingsTransfersTitle,
      l10n.settingsTransfersSubtitle,
      transfersRoute,
    ),
    at(
      general,
      l10n.readAloudSpeed,
      l10n.settingsReadAloudSpeedSubtitle,
    ),
    at(
      general,
      l10n.settingsShowDebugViewsTitle,
      l10n.settingsShowDebugViewsSubtitle,
    ),
  ];
}
