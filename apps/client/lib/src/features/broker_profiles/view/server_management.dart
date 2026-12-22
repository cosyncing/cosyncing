import 'dart:async';

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/features/broker_profiles/controller/broker_profile_manager_controller.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/broker_profiles/view/server_icons.dart';
import 'package:cosyncing_client/src/features/updates/controller/updates_controller.dart';
import 'package:cosyncing_client/src/platform/update/web_handoff_participants.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// The slug widget keys use for a saved server.
String savedServerSlug(String id) {
  final slug = id
      .toLowerCase()
      .replaceAll(RegExp('[^a-z0-9]+'), '_')
      .replaceAll(RegExp(r'^_+|_+$'), '');
  return slug.isEmpty ? 'profile' : slug;
}

/// What Updates last read from [profile]. Asking never starts a check.
UpdateServerRow? savedServerObservation(WidgetRef ref, BrokerProfile profile) =>
    ref
        .watch(savedServerUpdateObservationsProvider)
        .where(
          (row) =>
              row.profile.id == profile.id &&
              row.profile.incarnationId == profile.incarnationId &&
              row.profile.baseUri == profile.baseUri &&
              row.profile.credentialKey == profile.credentialKey,
        )
        .firstOrNull;

/// Asks before removing [profile] from this device.
Future<bool> confirmServerDelete(
  BuildContext context,
  BrokerProfile profile,
) async {
  final l10n = AppLocalizations.of(context);
  return await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(l10n.brokerProfileDeleteTitle),
          content: SelectableText(
            profile.credentialKey == null
                ? l10n.brokerProfileDeleteWithoutToken(profile.displayName)
                : l10n.brokerProfileDeleteWithToken(profile.displayName),
          ),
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
        ),
      ) ??
      false;
}

/// Edits one saved server. Pops with the saved server, or null when cancelled.
///
/// Addresses normally belong to the server page. Only a server whose identity
/// was never verified, which cannot hold several, changes its one address here.
class ServerEditDialog extends ConsumerStatefulWidget {
  /// Edits the name and icon, or only the address when [address] is set.
  const ServerEditDialog({
    required this.profile,
    this.address = false,
    super.key,
  });

  /// The saved server being edited.
  final BrokerProfile profile;

  /// Whether this edits the address instead of the name and icon.
  final bool address;

  @override
  ConsumerState<ServerEditDialog> createState() => _ServerEditDialogState();
}

class _ServerEditDialogState extends ConsumerState<ServerEditDialog> {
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
      final saved = await ref
          .read(brokerProfileManagerControllerProvider)
          .saveProfileEdits(
            profileId: widget.profile.id,
            displayName: _displayNameController.text,
            baseUri: _baseUriController.text,
            expectedProfile: widget.profile,
          );
      if (mounted) {
        Navigator.of(context).pop(saved);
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
      title: Text(
        widget.address ? l10n.serverChangeAddress : l10n.serverNameAndIcon,
      ),
      content: Form(
        key: _formKey,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 460),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (widget.address)
                TextFormField(
                  controller: _baseUriController,
                  autofocus: true,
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
                )
              else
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
                  textInputAction: TextInputAction.done,
                  onFieldSubmitted: (_) => unawaited(_save()),
                  validator: (value) => (value == null || value.trim().isEmpty)
                      ? l10n.brokerProfileDisplayNameRequired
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
          onPressed: _isSaving ? null : () => Navigator.of(context).pop(),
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
