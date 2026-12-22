import 'dart:async';

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/app/router/app_routes.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components/contextual_details.dart';
import 'package:cosyncing_client/src/features/connection/model/connection_state.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/connection/view/server_identity_key.dart';
import 'package:cosyncing_client/src/features/pairing/view/pairing_page.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_frame.dart';
import 'package:cosyncing_client/src/platform/update/web_handoff_hold.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

/// Broker connection screen.
///
/// Provides a URL/host/port form for entering a broker endpoint,
/// validates the input, runs a health probe, and displays the
/// connection state (idle, validating, success, failure).
///
/// References:
/// - `docs/architecture/monorepo.md`
/// - `docs/protocol/contract-sync.md`
class ConnectionPage extends ConsumerStatefulWidget {
  /// Creates the [ConnectionPage].
  const ConnectionPage({
    this.showSessionsBack = false,
    this.addressOnly = false,
    super.key,
  });

  /// Shows contextual navigation back to the wide Sessions workspace.
  final bool showSessionsBack;

  /// Leaves out pairing and the server list, for a visitor who came from them
  /// and already chose to enter an address.
  final bool addressOnly;

  @override
  ConsumerState<ConnectionPage> createState() => _ConnectionPageState();
}

class _ConnectionPageState extends ConsumerState<ConnectionPage>
    with WebHandoffHold<ConnectionPage> {
  static const _defaultBrokerUrl = 'http://127.0.0.1:7734';

  final _urlController = TextEditingController();
  final _formKey = GlobalKey<FormState>();
  String? _committedUrl;

  // A half-typed broker endpoint lives only here until Connect is pressed, so
  // a web-update handoff must defer rather than clear the field (N3b).
  @override
  List<TextEditingController> get webHandoffControllers => [_urlController];

  @override
  bool webHandoffHasContent() {
    final value = _urlController.text;
    return value.isNotEmpty && value != _committedUrl;
  }

  @override
  void dispose() {
    _urlController.dispose();
    super.dispose();
  }

  Future<void> _onConnect() async {
    if (_formKey.currentState?.validate() ?? false) {
      if (_urlController.text.trim().isEmpty) {
        _urlController
          ..text = _defaultBrokerUrl
          ..selection = const TextSelection.collapsed(
            offset: _defaultBrokerUrl.length,
          );
      }
      final connected = await ref
          .read(connectionControllerProvider.notifier)
          .connect(_urlController.text, approveIdentity: _approveIdentity);
      if (!mounted || !connected) return;
      _committedUrl = _urlController.text;
      webHandoffContentChanged();
    }
  }

  Future<bool> _approveIdentity(Uri original, Uri proposed, String key) async {
    if (!mounted) return false;
    final l = AppLocalizations.of(context);
    return await showDialog<bool>(
          context: context,
          builder: (context) => AlertDialog(
            title: Text(l.routesVerifyTitle),
            scrollable: true,
            content: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(l.routesJoinHelp),
                const SizedBox(height: 12),
                SelectableText(original.origin),
                SelectableText(proposed.origin),
                const SizedBox(height: 12),
                Text(l.routesVerifyBody),
                const SizedBox(height: 8),
                ServerIdentityKey(key),
              ],
            ),
            actions: [
              // Keeping the servers apart is the safe answer to a mistaken
              // Enter key.
              TextButton(
                key: const Key('routes-identity-keep-separate'),
                autofocus: true,
                onPressed: () => Navigator.pop(context, false),
                child: Text(l.routesKeepSeparate),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(context, true),
                child: Text(l.routesJoin),
              ),
            ],
          ),
        ) ??
        false;
  }

  void _onReset() {
    _committedUrl = null;
    _urlController.clear();
    unawaited(ref.read(connectionControllerProvider.notifier).reset());
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final connState = ref.watch(connectionControllerProvider);

    return Scaffold(
      appBar: AppBar(
        leading: widget.showSessionsBack
            ? IconButton(
                key: const Key('connection-back-to-sessions'),
                tooltip: l10n.backToSessions,
                onPressed: () => context.go(sessionsRoute),
                icon: const Icon(Icons.arrow_back),
              )
            : WorkspaceFrameScope.leadingButton(context),
        title: Text(
          widget.addressOnly ? l10n.serversAddTitle : l10n.connectionTitle,
        ),
        actions: [
          if (!widget.addressOnly)
            TextButton.icon(
              key: const Key('connection-saved-servers'),
              onPressed: () => context.push(brokerProfilesRoute),
              icon: const Icon(Icons.dns_outlined),
              label: Text(l10n.savedServers),
            ),
          const SizedBox(width: 8),
        ],
      ),
      body: SafeArea(
        child: LayoutBuilder(
          builder: (context, constraints) {
            final direct = _ConnectionMethodCard(
              key: const Key('connection-direct-method'),
              icon: Icons.link,
              title: l10n.connectionDirectTitle,
              body: l10n.connectionDirectBody,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  _BrokerUrlForm(
                    formKey: _formKey,
                    urlController: _urlController,
                    isEnabled: connState.status != ConnectionStatus.validating,
                    onSubmitted: _onConnect,
                  ),
                  const SizedBox(height: 16),
                  _ConnectButton(
                    isLoading: connState.status == ConnectionStatus.validating,
                    onPressed: _onConnect,
                  ),
                  const SizedBox(height: 24),
                  _ConnectionStatusCard(
                    state: connState,
                    onRetry: () => unawaited(_onConnect()),
                  ),
                  if (connState.status != ConnectionStatus.idle) ...[
                    const SizedBox(height: 8),
                    TextButton(
                      onPressed: _onReset,
                      child: Text(l10n.connectionReset),
                    ),
                  ],
                ],
              ),
            );
            const pair = _PairingConnectionMethod();
            final methods = widget.addressOnly
                ? direct
                : constraints.maxWidth >= 900
                ? Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Expanded(child: direct),
                      const SizedBox(width: 20),
                      const Expanded(child: pair),
                    ],
                  )
                : Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [direct, const SizedBox(height: 20), pair],
                  );
            return SingleChildScrollView(
              padding: const EdgeInsets.all(24),
              child: Center(
                child: ConstrainedBox(
                  constraints: BoxConstraints(
                    maxWidth: widget.addressOnly ? 560 : 1120,
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      const _ManagedRuntimeOwnershipNotice(),
                      const SizedBox(height: 24),
                      methods,
                    ],
                  ),
                ),
              ),
            );
          },
        ),
      ),
    );
  }
}

/// Setup-time ownership disclosure for broker-managed agent runtimes.
///
/// Governed by `docs/architecture/client-ui.md`.
class _ManagedRuntimeOwnershipNotice extends StatelessWidget {
  const _ManagedRuntimeOwnershipNotice();

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final tokens = context.tokens;
    return DecoratedBox(
      decoration: BoxDecoration(
        color: tokens.surface2,
        border: Border.all(color: tokens.separator),
        borderRadius: BorderRadius.circular(tokens.radiusLg),
      ),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Icon(Icons.admin_panel_settings_outlined, color: tokens.accent),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  SelectableText(
                    l10n.connectionManagedRuntimeTitle,
                    style: Theme.of(context).textTheme.titleSmall,
                  ),
                  const SizedBox(height: 8),
                  SelectableText(
                    l10n.connectionManagedRuntimeBody,
                    style: Theme.of(context).textTheme.bodySmall?.copyWith(
                      color: tokens.textSecondary,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Broker URL input form field.
class _BrokerUrlForm extends StatelessWidget {
  const _BrokerUrlForm({
    required this.formKey,
    required this.urlController,
    required this.isEnabled,
    required this.onSubmitted,
  });

  final GlobalKey<FormState> formKey;
  final TextEditingController urlController;
  final bool isEnabled;
  final VoidCallback onSubmitted;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return Form(
      key: formKey,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            l10n.connectionBrokerUrlLabel,
            style: Theme.of(context).textTheme.titleMedium,
          ),
          const SizedBox(height: 8),
          TextFormField(
            key: const Key('connection-server-address-field'),
            controller: urlController,
            enabled: isEnabled,
            decoration: const InputDecoration(
              hintText: _ConnectionPageState._defaultBrokerUrl,
              border: OutlineInputBorder(),
              prefixIcon: Icon(Icons.link),
            ),
            keyboardType: TextInputType.url,
            textInputAction: TextInputAction.done,
            autocorrect: false,
            onFieldSubmitted: isEnabled ? (_) => onSubmitted() : null,
          ),
          const SizedBox(height: 8),
          SelectableText(
            l10n.connectionBrokerUrlHint,
            style: Theme.of(context).textTheme.bodySmall?.copyWith(
              color: Theme.of(context).colorScheme.onSurfaceVariant,
            ),
          ),
        ],
      ),
    );
  }
}

class _PairingConnectionMethod extends StatelessWidget {
  const _PairingConnectionMethod();

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return _ConnectionMethodCard(
      key: const Key('connection-pair-method'),
      icon: Icons.qr_code_2,
      title: l10n.connectionPairTitle,
      body: l10n.connectionPairBody,
      child: const PairingForm(showHeader: false),
    );
  }
}

class _ConnectionMethodCard extends StatelessWidget {
  const _ConnectionMethodCard({
    required this.icon,
    required this.title,
    required this.body,
    required this.child,
    super.key,
  });

  final IconData icon;
  final String title;
  final String body;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Icon(icon, color: tokens.accent),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(title, style: Theme.of(context).textTheme.titleMedium),
                  const SizedBox(height: 8),
                  Text(
                    body,
                    style: Theme.of(context).textTheme.bodySmall?.copyWith(
                      color: tokens.textSecondary,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
        const SizedBox(height: 20),
        child,
      ],
    );
  }
}

/// Connect button with loading state.
class _ConnectButton extends StatelessWidget {
  const _ConnectButton({required this.isLoading, required this.onPressed});

  final bool isLoading;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return FilledButton.icon(
      onPressed: isLoading ? null : onPressed,
      icon: isLoading
          ? const SizedBox(
              width: 16,
              height: 16,
              child: CircularProgressIndicator(strokeWidth: 2),
            )
          : const Icon(Icons.wifi_find),
      label: Text(
        isLoading ? l10n.connectionConnecting : l10n.connectionConnect,
      ),
    );
  }
}

/// Card displaying the current connection state.
class _ConnectionStatusCard extends StatelessWidget {
  const _ConnectionStatusCard({required this.state, required this.onRetry});

  final ConnectionStateModel state;

  /// Asks the server again; offered when it took the connection but did not
  /// answer in time.
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final tokens = context.tokens;
    final detail = state.technicalDetail;
    final status = switch (state) {
      ConnectionStateModel(status: ConnectionStatus.idle) => _StatusRow(
        icon: Icons.circle_outlined,
        color: tokens.statusIdle,
        title: l10n.connectionIdleTitle,
        subtitle: l10n.connectionIdleBody,
      ),
      ConnectionStateModel(status: ConnectionStatus.validating) => _StatusRow(
        icon: Icons.sync,
        color: tokens.statusNeedsInput,
        title: l10n.connectionCheckingTitle,
        subtitle: l10n.connectionCheckingBody,
      ),
      ConnectionStateModel(
        status: ConnectionStatus.success,
        :final machine,
        :final groupedServer,
        :final brokerUrl,
      ) =>
        _StatusRow(
          icon: Icons.check_circle,
          color: tokens.statusWorking,
          title: l10n.connectionConnectedTitle,
          subtitle: groupedServer != null
              ? l10n.connectionGrouped(groupedServer)
              : machine != null
              ? l10n.connectionConnectedMachine(machine)
              : l10n.connectionConnectedAt(brokerUrl?.toString() ?? '—'),
        ),
      ConnectionStateModel(
        status: ConnectionStatus.failure,
        :final failureKind,
      ) =>
        _StatusRow(
          icon: Icons.error,
          color: tokens.statusError,
          title: l10n.connectionFailedTitle,
          subtitle: switch (failureKind) {
            ConnectionFailureKind.invalidAddress => l10n.connectionInvalidUrl,
            ConnectionFailureKind.brokerUnhealthy =>
              l10n.connectionBrokerUnhealthy,
            ConnectionFailureKind.saveFailed => l10n.brokerProfileSaveFailed,
            ConnectionFailureKind.noAnswer => l10n.connectionBrokerNoAnswer,
            ConnectionFailureKind.unreachable ||
            null => l10n.connectionBrokerUnreachable,
          },
        ),
    };
    final offerRetry =
        state.status == ConnectionStatus.failure &&
        state.failureKind == ConnectionFailureKind.noAnswer;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            ContextualDetails(
              label: l10n.connectionFailedTitle,
              detail: detail,
              child: SelectionArea(child: status),
            ),
            if (offerRetry) ...[
              const SizedBox(height: 12),
              Align(
                alignment: AlignmentDirectional.centerStart,
                child: OutlinedButton.icon(
                  key: const Key('connection-retry'),
                  onPressed: onRetry,
                  icon: const Icon(Icons.refresh),
                  label: Text(l10n.retry),
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// A status row with icon, title, and subtitle.
class _StatusRow extends StatelessWidget {
  const _StatusRow({
    required this.icon,
    required this.color,
    required this.title,
    required this.subtitle,
  });

  final IconData icon;
  final Color color;
  final String title;
  final String subtitle;

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        Icon(icon, color: color, size: 32),
        const SizedBox(width: 16),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(title, style: Theme.of(context).textTheme.titleMedium),
              const SizedBox(height: 4),
              Text(
                subtitle,
                style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                  color: Theme.of(context).colorScheme.onSurfaceVariant,
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }
}
