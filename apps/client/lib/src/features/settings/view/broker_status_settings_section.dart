import 'dart:async';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/app/router/app_routes.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/design/components/contextual_details.dart';
import 'package:cosyncing_client/src/features/settings/controller/managed_runtime_controller.dart';
import 'package:cosyncing_client/src/features/settings/view/settings_common.dart';
import 'package:cosyncing_client/src/platform/update/desktop_client_update.dart';
import 'package:cosyncing_client/src/platform/update/desktop_client_update_provider.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

/// Broker health, build compatibility, and signed-update controls.
class BrokerStatusSettingsSection extends ConsumerWidget {
  /// Creates the broker status section.
  const BrokerStatusSettingsSection({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final state = ref.watch(managedRuntimeControllerProvider);
    return SettingsSection(
      title: l10n.settingsBrokerAndUpdateSection,
      child: state.when(
        loading: () => const Center(child: CircularProgressIndicator()),
        error: (_, _) => Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            SelectableText(l10n.settingsBrokerStatusUnavailable),
            TextButton(
              onPressed: () => unawaited(
                ref
                    .read(managedRuntimeControllerProvider.notifier)
                    .refresh(freshRuntimeProbe: true),
              ),
              child: Text(l10n.retry),
            ),
          ],
        ),
        data: (data) {
          if (!data.connected) {
            return SelectableText(l10n.settingsConnectToInspectBroker);
          }
          return Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              _BrokerHealthRow(health: data.health),
              _BrokerVersionRow(
                health: data.productHealth,
                update: data.brokerUpdate,
                onUpdate: (_) async {
                  await context.push<void>(updatesRoute);
                },
              ),
              const _DesktopUpdatesLink(),
            ],
          );
        },
      ),
    );
  }
}

/// Owner-controlled exposure gate for direct workspace-file browsing.
class WorkspaceBrowsingSettingsSection extends ConsumerWidget {
  /// Creates the workspace browsing settings section.
  const WorkspaceBrowsingSettingsSection({super.key});

  Future<void> _change(
    BuildContext context,
    WidgetRef ref, {
    required bool enabled,
    required bool anywhere,
  }) async {
    final l10n = AppLocalizations.of(context);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(
          enabled
              ? l10n.settingsWorkspaceBrowsingEnableTitle
              : l10n.settingsWorkspaceBrowsingDisableTitle,
        ),
        content: SelectionArea(
          child: Text(
            enabled
                ? [
                    l10n.settingsWorkspaceBrowsingEnableBody,
                    if (anywhere) l10n.settingsWorkspaceBrowsingEnableAnywhere,
                  ].join('\n\n')
                : l10n.settingsWorkspaceBrowsingDisableBody,
          ),
        ),
        actions: [
          const SettingsDialogCancelButton(),
          SettingsDialogConfirmButton(
            label: enabled
                ? l10n.settingsWorkspaceBrowsingEnableAction
                : l10n.settingsWorkspaceBrowsingDisableAction,
          ),
        ],
      ),
    );
    if (confirmed != true || !context.mounted) return;
    try {
      await ref
          .read(managedRuntimeControllerProvider.notifier)
          .setWorkspaceBrowsing(enabled: enabled);
    } on Object {
      if (!context.mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.settingsWorkspaceBrowsingChangeFailed)),
      );
    }
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final state = ref.watch(managedRuntimeControllerProvider);
    final data = state.valueOrNull;
    final enabled = data?.health?.httpWorkspaceBrowsingEnabled;
    if (data?.connected != true || enabled == null) {
      return const SizedBox.shrink();
    }
    final l10n = AppLocalizations.of(context);
    final owner = data!.ownerOperationsAvailable;
    final anywhere = data.health!.opensFilesAnywhere;
    return SettingsSection(
      title: l10n.settingsWorkspaceBrowsingSection,
      child: SettingsSwitchRow(
        tileKey: const Key('settings-workspace-browsing'),
        title: l10n.settingsWorkspaceBrowsingTitle,
        subtitle: owner
            ? enabled
                  ? anywhere
                        ? l10n.settingsWorkspaceBrowsingOnAnywhere
                        : l10n.settingsWorkspaceBrowsingOn
                  : l10n.settingsWorkspaceBrowsingOff
            : l10n.settingsWorkspaceBrowsingOwnerOnly,
        value: enabled,
        onChanged: owner && !state.isLoading
            ? (value) => unawaited(
                _change(context, ref, enabled: value, anywhere: anywhere),
              )
            : null,
      ),
    );
  }
}

class _BrokerHealthRow extends StatelessWidget {
  const _BrokerHealthRow({required this.health});

  final BrokerHealthResponse? health;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final status = health?.status;
    final healthy = status == 'healthy';
    final statusText = switch (status) {
      'healthy' => l10n.settingsBrokerHealthHealthy,
      'degraded' => l10n.settingsBrokerHealthDegraded,
      'critical' => l10n.settingsBrokerHealthCritical,
      _ => l10n.settingsBrokerHealthUnknown,
    };
    return SettingsRow(
      title: Text(l10n.settingsBrokerHealthTitle),
      subtitle: SelectableText(
        statusText,
        style: healthy ? null : TextStyle(color: context.tokens.statusError),
      ),
    );
  }
}

/// The contextual version location opens the common update review.
class _DesktopUpdatesLink extends ConsumerWidget {
  const _DesktopUpdatesLink();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    if (!isDesktopClientPlatform(
      Theme.of(context).platform,
      isWeb: ref.watch(clientIsWebProvider),
    )) {
      return const SizedBox.shrink();
    }
    final l = AppLocalizations.of(context);
    return SettingsRow(
      key: const Key('settings-desktop-updates-link'),
      stackTrailing: true,
      title: Text(
        l.settingsAndroidAppUpdateTitle(
          ref.watch(desktopClientVersionProvider),
        ),
      ),
      subtitle: Text(l.updatesSubtitle),
      trailing: TextButton(
        key: const Key('settings-open-updates'),
        onPressed: () => context.push(updatesRoute),
        child: Text(l.updatesTitle),
      ),
    );
  }
}

/// Legacy npm ownership requires explicit installer migration
/// before signed updates.
/// No release check ran, so this remains an unknown update status.
const String _packageManagerOwnedDetail = 'upgrade-package-manager-owned';

/// Reported when a newer release needs a newer Bun runtime than the broker
/// runs, and this installation cannot install that runtime itself: the Bun was
/// chosen with `COSYNCING_BUN_BIN`, or the release pins no Bun build for this
/// host. Also a `status: unknown` snapshot, but one that carries the release it
/// found in `latestVersion`.
const String _runtimeUpgradeRequiredDetail = 'release-runtime-upgrade-required';

/// Update commands, worded as the broker's own guidance words them.
const String _packageManagerInstallerUrl = 'https://cosyncing.com/#install';
const String _brokerUpdateCommand = 'cosy update';

class _BrokerVersionRow extends StatelessWidget {
  const _BrokerVersionRow({
    required this.health,
    required this.update,
    required this.onUpdate,
  });

  final HealthResponse? health;
  final BrokerUpdateSnapshot? update;
  final Future<void> Function(BrokerUpdateSnapshot update) onUpdate;

  @override
  Widget build(BuildContext context) {
    final contract = health?.contract;
    final snapshot = update;
    // `Current` claims a check ran and found nothing newer. Only the broker's
    // own `current` status supports that claim: an npm install never checks at
    // all, and an unreachable or unconfigured channel reports `unknown`.
    // Calling either one "Current" tells the operator they are up to date on
    // the strength of no evidence whatsoever.
    final packageManaged = snapshot?.detailCode == _packageManagerOwnedDetail;
    // A newer release exists, but `cosy update` would refuse it until the Bun
    // runtime moves. Neither "Not checked" nor an update button is true here.
    final runtimeUpgradeRequired =
        snapshot?.detailCode == _runtimeUpgradeRequiredDetail;
    final checked = snapshot?.status == 'current';
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);

    Widget trailing() {
      if (snapshot != null && snapshot.updateAvailable) {
        return FilledButton.tonal(
          key: const Key('settings-update-broker'),
          onPressed: () => unawaited(onUpdate(snapshot)),
          child: Text(
            l10n.settingsUpdateToVersion(
              snapshot.latestVersion ?? l10n.settingsUpdateBrokerLatestFallback,
            ),
          ),
        );
      }
      if (packageManaged) {
        return StatusPill(
          key: const Key('settings-broker-status-package-managed'),
          label: l10n.settingsBrokerStatusPackageManaged,
          color: tokens.statusIdle,
          icon: Icons.inventory_2_outlined,
        );
      }
      if (runtimeUpgradeRequired) {
        return StatusPill(
          key: const Key('settings-broker-status-runtime-upgrade-required'),
          label: l10n.settingsBrokerStatusRuntimeUpgradeRequired,
          color: tokens.statusNeedsInput,
          icon: Icons.upgrade,
        );
      }
      if (checked) {
        return StatusPill(
          key: const Key('settings-broker-status-current'),
          label: l10n.settingsBrokerStatusCurrent,
          color: tokens.statusWorking,
        );
      }
      return StatusPill(
        key: const Key('settings-broker-status-unchecked'),
        label: l10n.settingsBrokerStatusNotChecked,
        color: tokens.statusIdle,
      );
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        ContextualDetails(
          label: l10n.settingsBrokerVersionTitle(
            health?.version ?? l10n.settingsBrokerVersionUnknown,
          ),
          detailsBuilder: contract == null
              ? null
              : () => l10n.settingsBrokerContractDetails(
                  contract.revision,
                  contract.surfaceHash,
                ),
          child: SettingsRow(
            key: const Key('settings-broker-version'),
            title: SelectableText(
              l10n.settingsBrokerVersionTitle(
                health?.version ?? l10n.settingsBrokerVersionUnknown,
              ),
            ),
            subtitle: SelectableText(
              contract == null
                  ? l10n.settingsBrokerContractLegacy
                  : l10n.settingsBrokerContractCompatible,
            ),
            trailing: trailing(),
          ),
        ),
        // The pill says the broker will not update itself; this says what does.
        // Without it, the honest state is just a dead end.
        if (packageManaged)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: SelectableText(
              key: const Key('settings-broker-package-managed-body'),
              l10n.settingsBrokerPackageManagedBody(
                _packageManagerInstallerUrl,
                _brokerUpdateCommand,
              ),
              style: Theme.of(
                context,
              ).textTheme.labelMedium?.copyWith(color: tokens.textSecondary),
            ),
          ),
        if (runtimeUpgradeRequired)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: SelectableText(
              key: const Key('settings-broker-runtime-upgrade-required-body'),
              l10n.settingsBrokerRuntimeUpgradeRequiredBody(
                snapshot?.latestVersion ??
                    l10n.settingsUpdateBrokerLatestFallback,
                _brokerUpdateCommand,
              ),
              style: Theme.of(
                context,
              ).textTheme.labelMedium?.copyWith(color: tokens.textSecondary),
            ),
          ),
      ],
    );
  }
}
