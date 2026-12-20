import 'dart:async';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/features/broker_profiles/view/add_server_sheet.dart';
import 'package:cosyncing_client/src/features/broker_profiles/view/broker_profiles_page.dart';
import 'package:cosyncing_client/src/features/connection/data/broker_identity_store.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/connection/view/broker_connection_gate.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/settings/controller/managed_runtime_controller.dart';
import 'package:cosyncing_client/src/features/settings/view/broker_status_settings_section.dart';
import 'package:cosyncing_client/src/features/settings/view/settings_common.dart';
import 'package:cosyncing_client/src/platform/update/desktop_client_update.dart';
import 'package:cosyncing_client/src/platform/update/desktop_client_update_provider.dart';
import 'package:cosyncing_client/src/platform/update/web_client_update_provider.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Saved servers, connection recovery and the selected server’s health.
class BrokerDevicesSettingsPage extends StatelessWidget {
  /// Creates the server management page.
  const BrokerDevicesSettingsPage({super.key});

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return Scaffold(
      appBar: AppBar(title: Text(l10n.settingsCategoryBrokerTitle)),
      body: SettingsPageBody(
        children: [
          SettingsSection(
            title: l10n.savedServers,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const BrokerProfilesPage(embedded: true),
                const SizedBox(height: 8),
                FilledButton.tonalIcon(
                  key: const Key('servers-add'),
                  onPressed: () => unawaited(showAddServerChoices(context)),
                  icon: const Icon(Icons.add, size: 18),
                  label: Text(l10n.serversAddTitle),
                ),
              ],
            ),
          ),
          const BrokerConnectionGate(),
          const _ClientCompatibilityFallback(),
          const BrokerStatusSettingsSection(),
          const WorkspaceBrowsingSettingsSection(),
        ],
      ),
    );
  }
}

/// Profile-qualified fallback when no stronger update notice owns the page.
///
/// A waiting web worker means the fix is already downloaded and the page is
/// moving this tab into it (N3b), so telling the user their client is behind
/// would be advice about a problem that is in the middle of resolving itself.
/// The desktop version pointer also wins when its release comparison says this
/// app is behind. Native clients with no decisive release comparison, and web
/// clients with no waiting build, still need a durable, non-session explanation
/// of a writable `clientBehind` overlap.
class _ClientCompatibilityFallback extends ConsumerWidget {
  const _ClientCompatibilityFallback();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final profile = ref.watch(activeBrokerProfileProvider);
    final source = RosterSource.of(profile);
    if (profile == null || source == null) return const SizedBox.shrink();

    final webUpdate = ref.watch(webClientUpdateProvider).valueOrNull;
    if (webUpdate == null || webUpdate.updateReady) {
      return const SizedBox.shrink();
    }
    final hello = ref
        .watch(brokerHelloIdentityProvider(source.storageKey))
        .valueOrNull;
    final compatibility = hello?.compatibility;
    final client = compatibility?.client;
    final clientVersion = ref.watch(desktopClientVersionProvider);
    if (compatibility?.status != BrokerClientCompatibilityStatus.clientBehind ||
        (compatibility?.readOnly ?? true) ||
        hello?.clientVersion != clientVersion ||
        client == null ||
        client.revision != cosyncingClientContractRevision ||
        client.minimumBrokerRevision != cosyncingClientMinimumBrokerRevision ||
        client.surfaceHash != cosyncingClientContractSurfaceHash) {
      return const SizedBox.shrink();
    }

    final platform = Theme.of(context).platform;
    String? brokerVersion;
    if (isDesktopClientPlatform(platform, isWeb: kIsWeb)) {
      final runtime = ref.watch(managedRuntimeControllerProvider);
      final runtimeValue = runtime.valueOrNull;
      // The controller deliberately retains A while B loads. Only B's own
      // snapshot may arbitrate B's update guidance while that read is pending.
      // Once the read settles with an error, the runtime section cannot render
      // its desktop pointer. Leave the comparison unresolved so the validated,
      // source-qualified compatibility result owns the remaining guidance.
      final settledError = runtime.hasError && !runtime.isLoading;
      if (!settledError) {
        if (runtimeValue?.brokerScopeKey != source.storageKey) {
          return const SizedBox.shrink();
        }
        brokerVersion = runtimeValue?.productHealth?.version;
      }
    }
    final guidance = resolveClientUpdateGuidance(
      platform: platform,
      isWeb: kIsWeb,
      brokerVersion: brokerVersion,
      clientVersion: clientVersion,
      compatibilityFallbackAvailable: true,
    );
    if (guidance != ClientUpdateGuidance.compatibilityFallback) {
      return const SizedBox.shrink();
    }

    final l10n = AppLocalizations.of(context);
    return Padding(
      padding: const EdgeInsets.only(bottom: 16),
      child: SettingsSection(
        title: l10n.settingsCompatibilityTitle,
        child: SelectableText(
          l10n.settingsClientBehindMessage(profile.displayName),
          key: const Key('settings-client-behind-compatibility'),
        ),
      ),
    );
  }
}
