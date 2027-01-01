import 'dart:async';
import 'dart:math' as math;

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/design/window_size_class.dart';
import 'package:cosyncing_client/src/features/broker_profiles/controller/broker_profile_manager_controller.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/broker_profiles/provider/broker_profile_providers.dart';
import 'package:cosyncing_client/src/features/broker_profiles/view/server_icons.dart';
import 'package:cosyncing_client/src/features/connection/controller/broker_route_coordinator.dart';
import 'package:cosyncing_client/src/features/connection/model/broker_routes.dart';
import 'package:cosyncing_client/src/features/connection/provider/broker_route_providers.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/connection/view/broker_addresses_page.dart';
import 'package:cosyncing_client/src/features/sessions/list/quick_return.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/session_navigation.dart';
import 'package:cosyncing_client/src/platform/clock/app_clock.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// The sidebar footer's server switcher: every saved server one tap away,
/// then adding one and managing them all.
///
/// The menu is as wide as the footer row it opens from and flips above it,
/// so on a phone's drawer and a desktop sidebar alike it reads as the row
/// unfolding rather than as a dialog somewhere else. Saved servers are read
/// only while the menu is open: the footer itself stays as cheap as a label.
class WorkspaceServerSwitcher extends ConsumerWidget {
  /// Creates the switcher around the footer row [builder] draws.
  const WorkspaceServerSwitcher({
    required this.activeSubtitle,
    required this.onAddServer,
    required this.onManageServers,
    required this.builder,
    this.minMenuWidth = 0,
    super.key,
  });

  /// Menu width when the anchor is narrower.
  final double minMenuWidth;

  /// The footer's own status line for the server in use.
  final String? activeSubtitle;

  /// Starts adding a server.
  final VoidCallback onAddServer;

  /// Opens Settings → Servers.
  final VoidCallback onManageServers;

  /// Draws the anchor; call `toggle` to open or close the menu.
  final Widget Function(BuildContext context, VoidCallback toggle) builder;

  /// Switches to [profile] from the switcher's own [context] and [ref].
  ///
  /// Never from an entry's: [MenuItemButton] closes the menu, unmounting
  /// every entry, a frame before it calls `onPressed`. An entry that switched
  /// for itself looked its ancestors up from a defunct element, and the tap
  /// silently did nothing.
  Future<void> _activate(
    BuildContext context,
    WidgetRef ref,
    BrokerProfile profile,
  ) async {
    if (!context.mounted) return;
    final messenger = ScaffoldMessenger.maybeOf(context);
    final failed = AppLocalizations.of(context).brokerProfileActivateFailed;
    try {
      await ref
          .read(brokerProfileManagerControllerProvider)
          .setActiveProfile(profile.id, expectedProfile: profile);
    } on BrokerProfileManagerException {
      messenger?.showSnackBar(SnackBar(content: Text(failed)));
    }
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final tokens = context.tokens;

    List<Widget> entries({required bool sheet}) {
      Widget action({
        required Key key,
        required StrokeGlyph glyph,
        required String label,
        required VoidCallback onPressed,
      }) => _SwitcherEntry(
        key: key,
        sheet: sheet,
        leading: StrokeIcon(glyph, color: tokens.textSecondary),
        onPressed: onPressed,
        child: Text(
          label,
          style: theme.textTheme.labelLarge?.copyWith(
            color: tokens.textSecondary,
            fontWeight: FontWeight.w400,
          ),
        ),
      );

      return [
        Padding(
          padding: const EdgeInsets.fromLTRB(12, 4, 12, 8),
          child: Text(
            l10n.settingsCategoryBrokerTitle,
            style: sheet
                ? theme.textTheme.titleMedium?.copyWith(
                    fontWeight: FontWeight.w600,
                  )
                : theme.textTheme.labelSmall?.copyWith(
                    color: tokens.textTertiary,
                  ),
          ),
        ),
        _ServerOptions(
          sheet: sheet,
          activeSubtitle: activeSubtitle,
          onSelect: (profile) => unawaited(_activate(context, ref, profile)),
        ),
        if (sheet)
          const Padding(
            padding: EdgeInsets.symmetric(horizontal: 12, vertical: 6),
            child: Divider(),
          ),
        action(
          key: const Key('workspace-server-icons'),
          glyph: StrokeGlyph.raspberry,
          label: l10n.serverIcons,
          onPressed: () => showServerIcons(
            context,
            ref.read(activeBrokerProfileProvider),
          ),
        ),
        if (ref.read(activeBrokerProfileProvider) case final profile?)
          action(
            key: const Key('workspace-server-addresses'),
            glyph: StrokeGlyph.router,
            label: l10n.routesManage,
            onPressed: () => Navigator.of(context).push<void>(
              MaterialPageRoute(
                builder: (_) => BrokerAddressesPage(profile: profile),
              ),
            ),
          ),
        if (!sheet) const SizedBox(height: 8),
        action(
          key: const Key('workspace-server-add'),
          glyph: StrokeGlyph.plus,
          label: l10n.serversAddTitle,
          onPressed: onAddServer,
        ),
        action(
          key: const Key('workspace-server-manage'),
          glyph: StrokeGlyph.settings,
          label: l10n.workspaceServerManage,
          onPressed: onManageServers,
        ),
      ];
    }

    if (WindowSizeClass.of(context) == WindowSizeClass.compact) {
      return builder(context, () async {
        final chosen = await showAppSheet<VoidCallback>(
          context,
          builder: (_) => SheetList(children: entries(sheet: true)),
        );
        if (context.mounted) chosen?.call();
      });
    }
    ref.watch(activeBrokerProfileProvider);

    return LayoutBuilder(
      builder: (context, constraints) {
        final width = math.max(constraints.maxWidth, minMenuWidth);
        return MenuAnchor(
          style: MenuStyle(
            backgroundColor: WidgetStatePropertyAll(
              theme.brightness == Brightness.dark
                  ? tokens.surface2
                  : tokens.surface,
            ),
            surfaceTintColor: const WidgetStatePropertyAll(Colors.transparent),
            elevation: const WidgetStatePropertyAll(8),
            minimumSize: WidgetStatePropertyAll(Size(width, 0)),
            maximumSize: WidgetStatePropertyAll(Size(width, 480)),
            padding: const WidgetStatePropertyAll(
              EdgeInsets.symmetric(vertical: 8),
            ),
            shape: WidgetStatePropertyAll(
              RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(tokens.radiusLg),
              ),
            ),
          ),
          alignmentOffset: const Offset(0, 4),
          // Otherwise the panel shrinks to its widest entry and ignores the
          // footer width set above.
          crossAxisUnconstrained: false,
          menuChildren: entries(sheet: false),
          builder: (context, controller, _) => builder(
            context,
            () => controller.isOpen ? controller.close() : controller.open(),
          ),
        );
      },
    );
  }
}

/// One entry of the switcher, in its menu or its sheet.
class _SwitcherEntry extends StatelessWidget {
  const _SwitcherEntry({
    required this.sheet,
    required this.leading,
    required this.onPressed,
    required this.child,
    this.trailing,
    super.key,
  });

  final bool sheet;
  final Widget leading;
  final Widget? trailing;
  final VoidCallback onPressed;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    if (!sheet) {
      return MenuItemButton(
        leadingIcon: leading,
        trailingIcon: trailing,
        onPressed: onPressed,
        child: child,
      );
    }
    return Semantics(
      button: true,
      child: InkWell(
        borderRadius: BorderRadius.circular(context.tokens.radiusMd),
        onTap: () => Navigator.pop(context, onPressed),
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 48),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
            child: Row(
              children: [
                SizedBox(width: 20, child: Center(child: leading)),
                const SizedBox(width: 12),
                Expanded(child: child),
                ?trailing,
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// One menu entry per saved server, the one in use checked.
class _ServerOptions extends ConsumerWidget {
  const _ServerOptions({
    required this.sheet,
    required this.activeSubtitle,
    required this.onSelect,
  });

  /// Whether the entries are rows of a sheet.
  final bool sheet;

  final String? activeSubtitle;

  /// Switches to a server that is not the one in use.
  final ValueChanged<BrokerProfile> onSelect;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final theme = Theme.of(context);
    final tokens = context.tokens;
    final profiles =
        ref.watch(brokerProfileListProvider).valueOrNull ??
        const <BrokerProfile>[];
    final activeId = ref.watch(activeBrokerProfileProvider)?.id;
    final previous = ref.watch(quickReturnProvider);
    final secondary = theme.textTheme.labelSmall?.copyWith(
      color: tokens.textTertiary,
    );

    Widget option(BrokerProfile profile) {
      final active = profile.id == activeId;
      final subtitle = active
          ? activeSubtitle ?? profile.displayAddress
          : profile.displayAddress;
      return _SwitcherEntry(
        key: Key('workspace-server-option-${profile.id}'),
        sheet: sheet,
        leading: ServerIcon(
          profile,
          color: active ? tokens.textPrimary : tokens.textSecondary,
        ),
        trailing: SizedBox.square(
          dimension: 16,
          child: active
              ? Icon(Icons.check, size: 16, color: tokens.textPrimary)
              : null,
        ),
        onPressed: active ? () {} : () => onSelect(profile),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 4),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                profile.displayName,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: theme.textTheme.labelLarge?.copyWith(
                  color: tokens.textPrimary,
                  fontWeight: active ? FontWeight.w700 : FontWeight.w400,
                ),
              ),
              Text(
                subtitle,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: secondary,
              ),
              if (previous != null &&
                  RosterSource.ofProfile(profile) ==
                      RosterSource.ofProfile(previous.profile))
                _RemainingTime(slot: previous),
              WorkspaceRouteSubtitle(profile: profile),
            ],
          ),
        ),
      );
    }

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [for (final profile in profiles) option(profile)],
    );
  }
}

/// Route-only status rebuilds this label rather than the workspace/transcript.
class WorkspaceRouteSubtitle extends ConsumerWidget {
  /// Uses an already loaded server observation; reading starts no probe.
  const WorkspaceRouteSubtitle({required this.profile, super.key});

  /// Logical server named by the surrounding row.
  final BrokerProfile profile;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    // Unsaved/legacy presentation models have no durable route binding.
    if (profile.incarnationId == null) return const SizedBox.shrink();
    final summary = ref.watch(
      brokerRouteCoordinatorProvider.select((value) {
        final state = value.status(profile);
        if (state == null || state.server.addresses.length < 2) return null;
        final active = state.server.addresses
            .where((a) => a.id == state.activeRouteId)
            .firstOrNull;
        return (
          state.phase,
          state.server.mode,
          active?.label,
          state.observations[state.activeRouteId]?.medianMilliseconds?.round(),
        );
      }),
    );
    if (summary == null) return const SizedBox.shrink();
    final l = AppLocalizations.of(context);
    final (phase, mode, label, milliseconds) = summary;
    return Text(
      [
        if (mode == BrokerRouteMode.fixed) l.routesFixed else l.routesAutomatic,
        if (label != null) label,
        if (phase == BrokerRoutePhase.recovering ||
            phase == BrokerRoutePhase.switching)
          l.connectionConnecting,
        if (phase == BrokerRoutePhase.offline) l.sessionControlUnavailable,
        if (milliseconds != null) l.routesLatency(milliseconds.toString()),
      ].join(' · '),
      maxLines: 2,
      overflow: TextOverflow.ellipsis,
      style: Theme.of(context).textTheme.labelSmall?.copyWith(
        color: context.tokens.textTertiary,
      ),
    );
  }
}

/// A one-tap return. Closing a phone drawer leaves the deadline running.
class WorkspaceQuickReturn extends ConsumerStatefulWidget {
  /// Creates the previous-server shortcut.
  const WorkspaceQuickReturn({super.key});

  @override
  ConsumerState<WorkspaceQuickReturn> createState() =>
      _WorkspaceQuickReturnState();
}

class _WorkspaceQuickReturnState extends ConsumerState<WorkspaceQuickReturn> {
  bool _pending = false;

  Future<void> _return(QuickReturn slot) async {
    final wanted = captureWorkspaceNavigation(context, ref);
    setState(() => _pending = true);
    final switched = await ref
        .read(brokerProfileManagerControllerProvider)
        .switchToAvailable(
          slot.profile,
          stillWanted: () =>
              wanted() &&
              ref.read(quickReturnProvider) == slot &&
              ref.read(appMonotonicClockProvider)() < slot.until,
        );
    if (mounted && !switched && ref.read(quickReturnProvider) == slot) {
      await ref.read(quickReturnProvider.notifier).recheck();
    }
    if (!mounted) return;
    setState(() => _pending = false);
    if (!wanted()) return;
    if (switched) {
      final scaffold = Scaffold.maybeOf(context);
      if (scaffold != null && scaffold.isDrawerOpen) scaffold.closeDrawer();
    } else {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            AppLocalizations.of(context).brokerProfileActivateFailed,
          ),
        ),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final slot = ref.watch(quickReturnProvider);
    if (slot == null) return const SizedBox.shrink();
    final l = AppLocalizations.of(context);
    return TextButton.icon(
      key: const Key('workspace-quick-return'),
      style: TextButton.styleFrom(alignment: Alignment.centerLeft),
      onPressed: _pending ? null : () => _return(slot),
      icon: ServerIcon(slot.profile, size: 16),
      label: Text(
        _pending
            ? l.connectionConnecting
            : l.serverReturnTo(slot.profile.displayName),
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
      ),
    );
  }
}

class _RemainingTime extends ConsumerWidget {
  const _RemainingTime({required this.slot});
  final QuickReturn slot;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final clock = ref.watch(appMonotonicClockProvider);
    return StreamBuilder<int>(
      stream: Stream.periodic(const Duration(seconds: 1), (i) => i),
      builder: (context, _) {
        final seconds = ((slot.until - clock()).inMilliseconds / 1000).ceil();
        if (seconds <= 0) return const SizedBox.shrink();
        final time =
            '${seconds ~/ 60}:${(seconds % 60).toString().padLeft(2, '0')}';
        return Text(
          AppLocalizations.of(context).serverReturnRemaining(time),
          style: Theme.of(
            context,
          ).textTheme.labelSmall?.copyWith(color: context.tokens.accent),
        );
      },
    );
  }
}
