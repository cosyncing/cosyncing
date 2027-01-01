import 'dart:async';

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/app/router/app_routes.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/design/window_size_class.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_frame.dart';
import 'package:cosyncing_client/src/features/settings/view/agents_settings_page.dart';
import 'package:cosyncing_client/src/features/settings/view/broker_devices_settings_page.dart';
import 'package:cosyncing_client/src/features/settings/view/display_settings_page.dart';
import 'package:cosyncing_client/src/features/settings/view/general_settings_page.dart';
import 'package:cosyncing_client/src/features/settings/view/notification_settings_page.dart';
import 'package:cosyncing_client/src/features/settings/view/settings_common.dart';
import 'package:cosyncing_client/src/features/settings/view/settings_search.dart';
import 'package:cosyncing_client/src/features/usage/view/usage_report_page.dart';
import 'package:cosyncing_client/src/platform/update/desktop_client_update_provider.dart';
import 'package:cosyncing_client/src/platform/update/native_client_update.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

/// Settings adapts its category navigation to available width.
/// Phones open a separate category detail page; expanded layouts keep a quiet
/// category rail beside the selected page. Each category retains its services.

class SettingsPage extends ConsumerStatefulWidget {
  /// Creates the [SettingsPage].
  const SettingsPage({this.showSessionsBack = false, super.key});

  /// Shows contextual navigation back to the wide Sessions workspace.
  final bool showSessionsBack;

  @override
  ConsumerState<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends ConsumerState<SettingsPage> {
  SettingsCategory _selected = SettingsCategory.display;
  final _search = TextEditingController();

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final updateSemantics = l10n.settingsClientUpdateAvailableSemantics;
    final clientUpdateAvailable = ref.watch(
      nativeClientUpdateAvailableProvider,
    );
    final nativeUpdatesSupported = supportsNativeClientUpdates(
      ref.watch(clientTargetPlatformProvider),
      isWeb: ref.watch(clientIsWebProvider),
    );

    final wide = WindowSizeClass.of(context) == WindowSizeClass.expanded;
    const routes = {
      SettingsCategory.display: displaySettingsRoute,
      SettingsCategory.notifications: notificationSettingsRoute,
      SettingsCategory.broker: brokerDevicesSettingsRoute,
      SettingsCategory.agents: agentsSettingsRoute,
      SettingsCategory.usage: usageReportRoute,
      SettingsCategory.general: generalSettingsRoute,
    };
    void openCategory(SettingsCategory category) {
      if (wide) {
        setState(() => _selected = category);
      } else {
        unawaited(context.push(routes[category]!));
      }
    }

    final categories = <SettingsLinkTile>[
      SettingsLinkTile(
        tileKey: const Key('settings-category-display'),
        icon: StrokeGlyph.palette,
        title: l10n.settingsCategoryDisplayTitle,
        subtitle: l10n.settingsCategoryDisplaySubtitle,
        onTap: () => openCategory(SettingsCategory.display),
      ),
      SettingsLinkTile(
        tileKey: const Key('settings-category-notifications'),
        icon: StrokeGlyph.bell,
        title: l10n.settingsCategoryNotificationsTitle,
        subtitle: l10n.settingsCategoryNotificationsSubtitle,
        onTap: () => openCategory(SettingsCategory.notifications),
      ),
      SettingsLinkTile(
        tileKey: const Key('settings-category-broker'),
        icon: StrokeGlyph.server,
        title: l10n.settingsCategoryBrokerTitle,
        subtitle: l10n.settingsCategoryBrokerSubtitle,
        onTap: () => openCategory(SettingsCategory.broker),
      ),
      SettingsLinkTile(
        tileKey: const Key('settings-category-agents'),
        icon: StrokeGlyph.agent,
        title: l10n.settingsEnhancementAgentsQuota,
        subtitle: l10n.settingsEnhancementAgentsQuotaHint,
        onTap: () => openCategory(SettingsCategory.agents),
      ),
      SettingsLinkTile(
        tileKey: const Key('settings-category-usage'),
        icon: StrokeGlyph.chart,
        title: l10n.usageHubTileTitle,
        subtitle: l10n.usageHubTileSubtitle,
        onTap: () => openCategory(SettingsCategory.usage),
      ),
      SettingsLinkTile(
        tileKey: const Key('settings-category-general'),
        icon: StrokeGlyph.sliders,
        title: l10n.settingsCategoryGeneralTitle,
        subtitle: nativeUpdatesSupported
            ? l10n.settingsCategoryGeneralNativeSubtitle
            : l10n.settingsCategoryGeneralSubtitle,
        showAttentionDot: clientUpdateAvailable,
        onTap: () => openCategory(SettingsCategory.general),
      ),
    ];
    final query = _search.text;
    final searching = query.trim().isNotEmpty;
    final found = findSettings(
      l10n,
      query,
      names: {
        for (final category in SettingsCategory.values)
          category: categories[category.index].title,
      },
    );
    void openPlace(SettingsPlace place) {
      if (place.route case final route?) {
        unawaited(context.push(route));
        return;
      }
      // The report is no list of settings to scroll through.
      if (place.category != SettingsCategory.usage) {
        ref.read(settingsSearchTargetProvider.notifier).state = place.title;
      }
      openCategory(place.category);
    }

    final field = TextField(
      key: const Key('settings-search'),
      controller: _search,
      onChanged: (_) => setState(() {}),
      textInputAction: TextInputAction.search,
      style: Theme.of(context).textTheme.bodySmall,
      decoration: InputDecoration(
        hintText: l10n.settingsSearch,
        isDense: true,
        prefixIcon: const Center(
          widthFactor: 1,
          heightFactor: 1,
          child: StrokeIcon(StrokeGlyph.search, size: 16),
        ),
        prefixIconConstraints: const BoxConstraints(minWidth: 36),
        contentPadding: const EdgeInsets.symmetric(vertical: 12),
        suffixIcon: searching
            ? IconButton(
                tooltip: l10n.clearSearch,
                onPressed: () => setState(_search.clear),
                icon: const StrokeIcon(StrokeGlyph.close, size: 14),
                style: IconButton.styleFrom(
                  padding: EdgeInsets.zero,
                  visualDensity: VisualDensity.standard,
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  minimumSize: const Size.square(32),
                ),
              )
            : null,
        suffixIconConstraints: const BoxConstraints(minWidth: 32),
      ),
    );
    final results = [
      if (found.isEmpty)
        Padding(
          padding: const EdgeInsets.symmetric(vertical: 16, horizontal: 12),
          child: Text(
            l10n.settingsSearchEmpty,
            style: Theme.of(context).textTheme.bodySmall?.copyWith(
              color: context.tokens.textSecondary,
            ),
          ),
        ),
      for (final place in found)
        ListTile(
          key: ValueKey('settings-found-${place.title}'),
          contentPadding: const EdgeInsets.symmetric(horizontal: 12),
          title: Text(
            place.title,
            style: Theme.of(context).textTheme.bodySmall,
          ),
          subtitle: Text(
            categories[place.category.index].title,
            style: Theme.of(context).textTheme.labelSmall?.copyWith(
              color: context.tokens.textTertiary,
            ),
          ),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(context.tokens.radiusMd),
          ),
          onTap: () => openPlace(place),
        ),
    ];
    return Scaffold(
      appBar: AppBar(
        leading: widget.showSessionsBack
            ? IconButton(
                key: const Key('settings-back-to-sessions'),
                tooltip: l10n.settingsBackToSessions,
                onPressed: () => context.go(sessionsRoute),
                icon: const StrokeIcon(StrokeGlyph.back, size: 20),
              )
            : WorkspaceFrameScope.leadingButton(context),
        title: Text(l10n.settingsTitle),
      ),
      body: SafeArea(
        child: wide
            ? Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SizedBox(
                    width: 224,
                    child: ListView(
                      padding: const EdgeInsets.all(16),
                      children: [
                        field,
                        const SizedBox(height: 12),
                        if (searching)
                          ...results
                        else
                          for (final (index, category) in categories.indexed)
                            Padding(
                              padding: const EdgeInsets.only(bottom: 4),
                              child: ListTile(
                                key: category.tileKey,
                                contentPadding: const EdgeInsets.symmetric(
                                  horizontal: 12,
                                ),
                                minLeadingWidth: 16,
                                horizontalTitleGap: 8,
                                leading: StrokeIcon(category.icon, size: 16),
                                title: Text(
                                  category.title,
                                  style: Theme.of(context).textTheme.bodySmall,
                                ),
                                trailing: category.showAttentionDot
                                    ? Semantics(
                                        label: updateSemantics,
                                        child: StatusDot(
                                          color:
                                              context.tokens.statusNeedsInput,
                                        ),
                                      )
                                    : null,
                                selected: _selected.index == index,
                                selectedTileColor: context.tokens.surface2,
                                shape: RoundedRectangleBorder(
                                  borderRadius: BorderRadius.circular(
                                    context.tokens.radiusMd,
                                  ),
                                ),
                                onTap: category.onTap,
                              ),
                            ),
                      ],
                    ),
                  ),
                  Expanded(
                    child: switch (_selected) {
                      SettingsCategory.display => const DisplaySettingsPage(),
                      SettingsCategory.notifications =>
                        const NotificationSettingsPage(),
                      SettingsCategory.broker =>
                        const BrokerDevicesSettingsPage(),
                      SettingsCategory.agents => const AgentsSettingsPage(),
                      SettingsCategory.usage => const UsageReportPage(),
                      SettingsCategory.general => const GeneralSettingsPage(),
                    },
                  ),
                ],
              )
            : SettingsPageBody(
                seeks: false,
                children: [
                  field,
                  const SizedBox(height: 12),
                  if (searching)
                    ...results
                  else
                    SettingsLinkGroup(tiles: categories),
                ],
              ),
      ),
    );
  }
}
