import 'dart:async';

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/app/router/app_routes.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/errors/localized_user_facing_error.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/broker_profiles/provider/broker_profile_providers.dart';
import 'package:cosyncing_client/src/features/broker_profiles/view/server_icons.dart';
import 'package:cosyncing_client/src/features/broker_profiles/view/server_management.dart';
import 'package:cosyncing_client/src/features/connection/controller/saved_server_grouping.dart';
import 'package:cosyncing_client/src/features/connection/provider/broker_route_providers.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/connection/view/broker_addresses_page.dart';
import 'package:cosyncing_client/src/features/settings/view/settings_common.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

/// Broker profile management surface.
///
/// Lists the saved servers. A row opens its server, where it is used, edited,
/// updated and deleted.
/// See `docs/architecture/client-ui.md`.
class BrokerProfilesPage extends ConsumerStatefulWidget {
  /// Creates the broker profile management page.
  const BrokerProfilesPage({this.embedded = false, super.key});

  /// Renders only the saved-server content for the outer Servers page.
  final bool embedded;

  @override
  ConsumerState<BrokerProfilesPage> createState() => _BrokerProfilesPageState();
}

class _BrokerProfilesPageState extends ConsumerState<BrokerProfilesPage> {
  bool _onScreen = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    // This page stays mounted behind the other tabs, so coming back to it
    // counts as opening it.
    final onScreen = TickerMode.valuesOf(context).enabled;
    if (onScreen && !_onScreen) {
      unawaited(ref.read(savedServerGroupingProvider).run());
    }
    _onScreen = onScreen;
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final profileList = ref.watch(brokerProfileListProvider);
    final activeProfile = ref.watch(activeBrokerProfileProvider);

    final content = Padding(
      padding: widget.embedded ? EdgeInsets.zero : const EdgeInsets.all(16),
      child: profileList.when(
        data: (profiles) => profiles.isEmpty
            ? _EmptyProfileState(
                onOpenConnection: () {
                  context.push(connectionRoute);
                },
              )
            : _ProfileListSection(
                profiles: profiles,
                activeProfileId: activeProfile?.id,
                shrinkWrap: widget.embedded,
              ),
        error: (error, _) => _ErrorState(
          message: localizedFailureMessage(
            l10n,
            error,
            lead: l10n.brokerProfilesLoadFailed,
          ),
        ),
        loading: () => const Center(child: CircularProgressIndicator()),
      ),
    );
    if (widget.embedded) return content;
    return Scaffold(
      appBar: AppBar(title: Text(l10n.brokerProfilesTitle)),
      body: SafeArea(child: content),
    );
  }
}

class _ProfileListSection extends StatelessWidget {
  const _ProfileListSection({
    required this.profiles,
    required this.activeProfileId,
    required this.shrinkWrap,
  });

  final List<BrokerProfile> profiles;
  final String? activeProfileId;
  final bool shrinkWrap;

  @override
  Widget build(BuildContext context) {
    Widget row(BrokerProfile profile) => _ProfileRow(
      profile: profile,
      isActive: profile.id == activeProfileId,
    );
    if (shrinkWrap) {
      return Column(children: [for (final profile in profiles) row(profile)]);
    }
    return ListView.builder(
      itemCount: profiles.length,
      itemBuilder: (context, index) => row(profiles[index]),
    );
  }
}

/// One saved server: what it is called and where it lives. The whole row
/// opens the server, where everything about it is changed.
class _ProfileRow extends ConsumerWidget {
  const _ProfileRow({required this.profile, required this.isActive});

  final BrokerProfile profile;
  final bool isActive;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final tokens = context.tokens;
    final id = savedServerSlug(profile.id);
    final route = ref.watch(brokerRouteCoordinatorProvider).status(profile);
    final address = route?.server.addresses
        .where((address) => address.id == route.activeRouteId)
        .firstOrNull;
    // Response time matters only where there is another address to prefer.
    final latency = (route?.server.addresses.length ?? 0) > 1
        ? route?.observations[address?.id]?.medianMilliseconds
        : null;
    final updateAvailable =
        savedServerObservation(ref, profile)?.available ?? false;
    return SettingsRow(
      key: Key('broker-profile-row-$id'),
      leading: ServerIcon(
        profile,
        size: 20,
        color: isActive ? tokens.textPrimary : tokens.textSecondary,
      ),
      title: Text(
        profile.displayName,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
      ),
      subtitle: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            [
              address?.origin.origin ?? profile.displayAddress,
              if (latency != null)
                l10n.routesLatency(
                  latency < 1 ? '<1' : latency.round().toString(),
                ),
            ].join(' · '),
            key: Key('broker-profile-address-$id'),
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
          ),
          if (updateAvailable) ...[
            const SizedBox(height: 4),
            StatusPill(
              key: Key('broker-profile-update-available-$id'),
              label: l10n.updatesAvailableBadge,
              color: tokens.accent,
              dense: true,
            ),
          ],
        ],
      ),
      trailing: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (isActive) ...[
            StatusPill(
              label: l10n.brokerProfileActive,
              color: tokens.statusWorking,
              dense: true,
            ),
            const SizedBox(width: 8),
          ],
          Icon(Icons.chevron_right, size: 16, color: tokens.textTertiary),
        ],
      ),
      onTap: () async {
        final grouping = ref.read(savedServerGroupingProvider);
        final page = MaterialPageRoute<void>(
          builder: (_) => BrokerAddressesPage(profile: profile),
        );
        unawaited(Navigator.of(context).push(page));
        // An edit there can give two servers one address, or show that they
        // are the same one. Wait until the page is gone: it owns the record.
        await page.completed;
        await grouping.run();
      },
    );
  }
}

class _EmptyProfileState extends StatelessWidget {
  const _EmptyProfileState({required this.onOpenConnection});

  final VoidCallback onOpenConnection;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final tokens = context.tokens;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        SelectionArea(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                l10n.brokerProfileEmptyTitle,
                style: theme.textTheme.bodyMedium?.copyWith(
                  color: tokens.textPrimary,
                ),
              ),
              const SizedBox(height: 4),
              Text(
                l10n.brokerProfileEmptyBody,
                style: theme.textTheme.bodySmall?.copyWith(
                  color: tokens.textTertiary,
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: 12),
        FilledButton.icon(
          key: const Key('broker-profile-empty-open-connection'),
          onPressed: onOpenConnection,
          icon: const Icon(Icons.link),
          label: Text(l10n.brokerProfileOpenConnection),
        ),
      ],
    );
  }
}

class _ErrorState extends StatelessWidget {
  const _ErrorState({required this.message});

  final String message;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: SelectableText(
        message,
        style: TextStyle(color: Theme.of(context).colorScheme.error),
      ),
    );
  }
}
