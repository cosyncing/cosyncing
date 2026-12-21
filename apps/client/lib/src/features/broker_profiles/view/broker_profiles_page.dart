import 'dart:async';

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/app/router/app_routes.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/errors/localized_user_facing_error.dart';
import 'package:cosyncing_client/src/features/broker_profiles/controller/broker_profile_manager_controller.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_credential.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/broker_profiles/provider/broker_profile_providers.dart';
import 'package:cosyncing_client/src/features/broker_profiles/view/server_icons.dart';
import 'package:cosyncing_client/src/features/connection/provider/broker_route_providers.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/connection/view/broker_addresses_page.dart';
import 'package:cosyncing_client/src/features/updates/controller/updates_controller.dart';
import 'package:cosyncing_client/src/platform/update/web_handoff_participants.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

/// Broker profile management surface.
///
/// Allows users to list, activate, edit, and delete saved broker profiles.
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
                onActivate: (profile) {
                  unawaited(_activateProfile(profile));
                },
                onEdit: (profile) {
                  unawaited(_openEditDialog(profile));
                },
                onDelete: (profile) {
                  unawaited(_confirmDelete(profile));
                },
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

  Future<void> _activateProfile(BrokerProfile profile) async {
    final l10n = AppLocalizations.of(context);
    try {
      await ref
          .read(brokerProfileManagerControllerProvider)
          .setActiveProfile(profile.id, expectedProfile: profile);
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(l10n.brokerProfileActivated(profile.displayName)),
          ),
        );
      }
    } on BrokerProfileManagerException {
      if (!mounted) {
        return;
      }
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(l10n.brokerProfileActivateFailed),
          backgroundColor: Theme.of(context).colorScheme.error,
        ),
      );
    }
  }

  Future<void> _confirmDelete(BrokerProfile profile) async {
    final l10n = AppLocalizations.of(context);
    final deleteMessage = profile.credentialKey == null
        ? l10n.brokerProfileDeleteWithoutToken(profile.displayName)
        : l10n.brokerProfileDeleteWithToken(profile.displayName);
    final shouldDelete = await showDialog<bool>(
      context: context,
      builder: (context) {
        return AlertDialog(
          title: Text(l10n.brokerProfileDeleteTitle),
          content: SelectableText(deleteMessage),
          actions: [
            TextButton(
              key: const Key('broker-profile-delete-cancel'),
              onPressed: () => Navigator.of(context).pop(false),
              child: Text(l10n.cancel),
            ),
            FilledButton(
              key: const Key('broker-profile-delete-confirm'),
              onPressed: () => Navigator.of(context).pop(true),
              child: Text(l10n.brokerProfileDeleteAction),
            ),
          ],
        );
      },
    );

    if (shouldDelete != true) {
      return;
    }

    try {
      await ref
          .read(brokerProfileManagerControllerProvider)
          .deleteProfile(profile.id, expectedProfile: profile);
      if (!mounted) {
        return;
      }
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.brokerProfileDeleted(profile.displayName))),
      );
    } on BrokerProfileManagerException {
      if (!mounted) {
        return;
      }
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(l10n.brokerProfileDeleteFailed),
          backgroundColor: Theme.of(context).colorScheme.error,
        ),
      );
    }
  }

  Future<void> _openEditDialog(BrokerProfile profile) async {
    final didSave = await showDialog<bool>(
      context: context,
      builder: (context) {
        return _EditProfileDialog(profile: profile);
      },
    );

    if (didSave != true) {
      return;
    }

    if (!mounted) {
      return;
    }
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(AppLocalizations.of(context).brokerProfileUpdated),
      ),
    );
  }
}

class _ProfileListSection extends StatelessWidget {
  const _ProfileListSection({
    required this.profiles,
    required this.activeProfileId,
    required this.shrinkWrap,
    required this.onActivate,
    required this.onEdit,
    required this.onDelete,
  });

  final List<BrokerProfile> profiles;
  final String? activeProfileId;
  final bool shrinkWrap;
  final ValueChanged<BrokerProfile> onActivate;
  final ValueChanged<BrokerProfile> onEdit;
  final ValueChanged<BrokerProfile> onDelete;

  @override
  Widget build(BuildContext context) {
    if (shrinkWrap) {
      return Column(
        children: [
          for (final profile in profiles) _buildProfileCard(context, profile),
        ],
      );
    }
    return ListView.builder(
      itemCount: profiles.length,
      itemBuilder: (context, index) =>
          _buildProfileCard(context, profiles[index]),
    );
  }

  Widget _buildProfileCard(BuildContext context, BrokerProfile profile) =>
      _ProfileRow(
        profile: profile,
        isActive: profile.id == activeProfileId,
        multiple: profiles.length > 1,
        onActivate: () => onActivate(profile),
        onEdit: () => onEdit(profile),
        onDelete: () => onDelete(profile),
      );
}

/// One saved server: what it is called and where it lives, with its actions
/// on the right. The server in use carries a check instead of a Use button.
class _ProfileRow extends ConsumerWidget {
  const _ProfileRow({
    required this.profile,
    required this.isActive,
    required this.multiple,
    required this.onActivate,
    required this.onEdit,
    required this.onDelete,
  });

  final BrokerProfile profile;
  final bool isActive;
  final bool multiple;
  final VoidCallback onActivate;
  final VoidCallback onEdit;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final tokens = context.tokens;
    final id = _sanitizeProfileId(profile.id);
    final routeStatus = ref
        .watch(brokerRouteCoordinatorProvider)
        .status(profile);
    final activeAddress = routeStatus?.server.addresses
        .where((address) => address.id == routeStatus.activeRouteId)
        .firstOrNull;
    final addressCount = routeStatus?.server.addresses.length ?? 0;
    // The user's name for the address in use, beside the origin it reaches.
    final activeLabel = activeAddress?.label.trim();
    final activeOrigin = activeAddress?.origin.origin;
    final addressText = activeOrigin == null
        ? profile.displayAddress
        : activeLabel == null ||
              activeLabel.isEmpty ||
              activeLabel == activeOrigin ||
              activeLabel == activeAddress?.origin.host
        ? activeOrigin
        : '$activeLabel · $activeOrigin';
    final latency =
        routeStatus?.observations[activeAddress?.id]?.medianMilliseconds;
    final observation = ref
        .watch(savedServerUpdateObservationsProvider)
        .where(
          (row) =>
              row.profile.id == profile.id &&
              row.profile.incarnationId == profile.incarnationId &&
              row.profile.baseUri == profile.baseUri &&
              row.profile.credentialKey == profile.credentialKey,
        )
        .firstOrNull;
    final iconStyle = IconButton.styleFrom(
      foregroundColor: tokens.textSecondary,
      hoverColor: tokens.surfaceHover,
      minimumSize: const Size.square(40),
      padding: EdgeInsets.zero,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(tokens.radiusMd),
      ),
    );
    final icon = ServerIcon(
      profile,
      color: isActive ? tokens.textPrimary : tokens.textTertiary,
    );
    final details = Row(
      children: [
        if (multiple) ...[
          IconButton(
            key: Key('server-icons-${profile.id}'),
            tooltip: l10n.serverIcons,
            style: iconStyle,
            onPressed: () => showServerIcons(context, profile),
            icon: icon,
          ),
          const SizedBox(width: 4),
        ] else ...[
          // Keep the address width on single-server phones. The same
          // picker is available from the name field in Edit.
          icon,
          const SizedBox(width: 12),
        ],
        Expanded(
          child: _ProfileAddressLink(
            onTap: () => Navigator.of(context).push<void>(
              MaterialPageRoute(
                builder: (_) => BrokerAddressesPage(profile: profile),
              ),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Wrap(
                  crossAxisAlignment: WrapCrossAlignment.center,
                  spacing: 8,
                  runSpacing: 4,
                  children: [
                    Text(
                      profile.displayName,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.bodyMedium?.copyWith(
                        color: tokens.textPrimary,
                        fontWeight: isActive ? FontWeight.w700 : null,
                      ),
                    ),
                    if (profile.credentialKey != null)
                      Text(
                        brokerCredentialKindForKey(profile.credentialKey!) ==
                                BrokerCredentialKind.peerToken
                            ? l10n.routesAccessPeer
                            : l10n.routesAccessOwner,
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: tokens.textSecondary,
                        ),
                      ),
                  ],
                ),
                const SizedBox(height: 4),
                Text(
                  addressText,
                  key: Key('broker-profile-address-$id'),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: tokens.textTertiary,
                  ),
                ),
                if (addressCount > 1) ...[
                  const SizedBox(height: 4),
                  Wrap(
                    spacing: 8,
                    runSpacing: 4,
                    children: [
                      MetadataChip(
                        label: '${l10n.routesTitle} · $addressCount',
                      ),
                      if (latency != null)
                        MetadataChip(
                          label: l10n.routesLatency(
                            latency < 1 ? '<1' : latency.round().toString(),
                          ),
                        ),
                    ],
                  ),
                ],
                if (observation?.inventory?.broker.running.version
                    case final version?) ...[
                  const SizedBox(height: 4),
                  Wrap(
                    spacing: 8,
                    runSpacing: 4,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      Text(
                        l10n.settingsBrokerVersionTitle(version),
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: tokens.textSecondary,
                        ),
                      ),
                      if (observation!.available)
                        StatusPill(
                          key: Key('broker-profile-update-available-$id'),
                          label: l10n.updatesAvailableBadge,
                          color: tokens.accent,
                          dense: true,
                        ),
                    ],
                  ),
                ],
              ],
            ),
          ),
        ),
      ],
    );
    final selection = isActive
        ? Padding(
            padding: const EdgeInsets.symmetric(horizontal: 8),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(Icons.check, size: 16, color: tokens.textSecondary),
                const SizedBox(width: 4),
                Flexible(
                  child: Text(
                    l10n.brokerProfileActive,
                    style: theme.textTheme.labelMedium?.copyWith(
                      color: tokens.textSecondary,
                    ),
                  ),
                ),
              ],
            ),
          )
        : TextButton(
            key: Key('broker-profile-activate-$id'),
            onPressed: onActivate,
            child: Text(l10n.brokerProfileUse),
          );
    final actions = Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        IconButton(
          key: Key('broker-profile-updates-$id'),
          style: iconStyle,
          icon: const Icon(Icons.system_update_alt, size: 18),
          onPressed: () => context.push(
            '$updatesRoute?server=${Uri.encodeQueryComponent(profile.id)}',
          ),
          tooltip: l10n.updatesTitle,
        ),
        IconButton(
          key: Key('broker-profile-edit-$id'),
          style: iconStyle,
          icon: const Icon(Icons.edit_outlined, size: 18),
          onPressed: onEdit,
          tooltip: l10n.brokerProfileEditTooltip,
        ),
        IconButton(
          key: Key('broker-profile-delete-$id'),
          style: iconStyle,
          icon: const Icon(Icons.delete_outline, size: 18),
          onPressed: onDelete,
          tooltip: l10n.brokerProfileDeleteTooltip,
        ),
      ],
    );
    return Padding(
      key: Key('broker-profile-row-$id'),
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: LayoutBuilder(
        builder: (context, constraints) {
          // Keep the entire row of controls out of the address's width on
          // phones and at larger text scales.
          final scale = MediaQuery.textScalerOf(context).scale(14) / 14;
          if (constraints.maxWidth < 480 * scale.clamp(1.0, 2.0)) {
            return Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                details,
                const SizedBox(height: 4),
                Row(
                  children: [
                    Expanded(
                      child: Align(
                        alignment: AlignmentDirectional.centerStart,
                        child: selection,
                      ),
                    ),
                    actions,
                  ],
                ),
              ],
            );
          }
          return Row(
            children: [
              Expanded(child: details),
              const SizedBox(width: 8),
              selection,
              actions,
            ],
          );
        },
      ),
    );
  }
}

/// Selection owns pointer gestures; this boundary supplies one short-tap,
/// keyboard and semantic activation without a competing tap recognizer.
class _ProfileAddressLink extends StatefulWidget {
  const _ProfileAddressLink({required this.child, required this.onTap});
  final Widget child;
  final VoidCallback onTap;
  @override
  State<_ProfileAddressLink> createState() => _ProfileAddressLinkState();
}

class _ProfileAddressLinkState extends State<_ProfileAddressLink> {
  bool _focused = false;
  bool _hovered = false;
  @override
  Widget build(BuildContext context) => FocusableActionDetector(
    mouseCursor: SystemMouseCursors.click,
    onShowFocusHighlight: (value) => setState(() => _focused = value),
    onShowHoverHighlight: (value) => setState(() => _hovered = value),
    shortcuts: const {
      SingleActivator(LogicalKeyboardKey.enter): ActivateIntent(),
      SingleActivator(LogicalKeyboardKey.space): ActivateIntent(),
    },
    actions: {
      ActivateIntent: CallbackAction<ActivateIntent>(
        onInvoke: (_) {
          widget.onTap();
          return null;
        },
      ),
    },
    child: Semantics(
      button: true,
      hint: AppLocalizations.of(context).routesManage,
      onTap: widget.onTap,
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: _hovered ? context.tokens.surfaceHover : null,
          border: Border.all(
            color: _focused
                ? Theme.of(context).colorScheme.primary
                : Colors.transparent,
          ),
          borderRadius: BorderRadius.circular(context.tokens.radiusSm),
        ),
        child: SelectionArea(
          child: SelectableTapRegion(
            onTap: widget.onTap,
            child: Row(
              children: [
                Expanded(child: widget.child),
                const SizedBox(width: 4),
                Icon(
                  Icons.chevron_right,
                  size: 16,
                  color: context.tokens.textTertiary,
                ),
              ],
            ),
          ),
        ),
      ),
    ),
  );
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

class _EditProfileDialog extends ConsumerStatefulWidget {
  const _EditProfileDialog({required this.profile});

  final BrokerProfile profile;

  @override
  ConsumerState<_EditProfileDialog> createState() => _EditProfileDialogState();
}

class _EditProfileDialogState extends ConsumerState<_EditProfileDialog> {
  final _formKey = GlobalKey<FormState>();
  late final TextEditingController _displayNameController;
  late final TextEditingController _baseUriController;
  bool _isSaving = false;
  bool _hasError = false;

  /// Defers a web-update handoff for as long as this editor is open (N3b).
  ///
  /// Its fields start prefilled and live only in widget state, so "empty" is
  /// never the safe signal a conditional hold needs. Closing the dialog is.
  VoidCallback? _releaseHandoffHold;

  @override
  void initState() {
    super.initState();
    _displayNameController = TextEditingController(
      text: widget.profile.displayName,
    );
    _baseUriController = TextEditingController(
      text: widget.profile.baseUri.toString(),
    );
    _releaseHandoffHold = WebHandoffParticipants.instance.hold();
  }

  @override
  void dispose() {
    _releaseHandoffHold?.call();
    _releaseHandoffHold = null;
    _displayNameController.dispose();
    _baseUriController.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    if (!(_formKey.currentState?.validate() ?? false)) {
      return;
    }

    setState(() {
      _isSaving = true;
      _hasError = false;
    });

    try {
      await ref
          .read(brokerProfileManagerControllerProvider)
          .saveProfileEdits(
            profileId: widget.profile.id,
            displayName: _displayNameController.text,
            baseUri: _baseUriController.text,
            expectedProfile: widget.profile,
          );
      if (mounted) {
        Navigator.of(context).pop(true);
      }
    } on FormatException {
      if (!mounted) {
        return;
      }
      setState(() {
        _hasError = true;
        _isSaving = false;
      });
    } on BrokerProfileManagerException {
      if (!mounted) {
        return;
      }
      setState(() {
        _hasError = true;
        _isSaving = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return AlertDialog(
      title: Text(l10n.brokerProfileEditTitle),
      content: Form(
        key: _formKey,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 460),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              TextFormField(
                controller: _displayNameController,
                key: const Key('broker-profile-edit-display-name-field'),
                decoration: InputDecoration(
                  labelText: l10n.brokerProfileDisplayName,
                  prefixIcon: IconButton(
                    tooltip: l10n.serverIcons,
                    onPressed: () => showServerIcons(context, widget.profile),
                    icon: ServerIcon(widget.profile),
                  ),
                  border: const OutlineInputBorder(),
                ),
                textInputAction: TextInputAction.next,
                validator: (value) => (value == null || value.trim().isEmpty)
                    ? l10n.brokerProfileDisplayNameRequired
                    : null,
              ),
              const SizedBox(height: 12),
              TextFormField(
                controller: _baseUriController,
                readOnly: widget.profile.sourceIdentity != null,
                key: const Key('broker-profile-edit-base-uri-field'),
                decoration: InputDecoration(
                  labelText: l10n.brokerProfileBaseUrl,
                  border: const OutlineInputBorder(),
                ),
                keyboardType: TextInputType.url,
                autocorrect: false,
                validator: (value) => (value == null || value.trim().isEmpty)
                    ? l10n.brokerProfileBaseUrlRequired
                    : null,
              ),
              if (_hasError) ...[
                const SizedBox(height: 12),
                SelectableText(
                  l10n.brokerProfileSaveFailed,
                  style: TextStyle(color: Theme.of(context).colorScheme.error),
                ),
              ],
            ],
          ),
        ),
      ),
      actions: [
        TextButton(
          key: const Key('broker-profile-edit-cancel'),
          onPressed: _isSaving ? null : () => Navigator.of(context).pop(false),
          child: Text(l10n.cancel),
        ),
        FilledButton(
          key: const Key('broker-profile-edit-save'),
          onPressed: _isSaving ? null : _save,
          child: _isSaving
              ? const SizedBox(
                  width: 14,
                  height: 14,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              : Text(l10n.save),
        ),
      ],
    );
  }
}

String _sanitizeProfileId(String id) {
  final slug = id
      .toLowerCase()
      .replaceAll(RegExp('[^a-z0-9]+'), '_')
      .replaceAll(RegExp(r'^_+|_+$'), '');
  return slug.isEmpty ? 'profile' : slug;
}
