import 'dart:async';
import 'dart:convert';

import 'package:broker_contract/broker_contract.dart'
    show cosyncingClientVersion;
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/app/router/app_routes.dart';
import 'package:cosyncing_client/src/app/router/router.dart';
import 'package:cosyncing_client/src/app/view/system_chrome_follows_theme.dart';
import 'package:cosyncing_client/src/design/app_fonts.dart';
import 'package:cosyncing_client/src/design/app_palette.dart';
import 'package:cosyncing_client/src/design/app_theme.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/state_mark_colors.dart';
import 'package:cosyncing_client/src/design/ui_scale.dart';
import 'package:cosyncing_client/src/features/attention/controller/attention_auto_read_runtime.dart';
import 'package:cosyncing_client/src/features/attention/controller/attention_feed_runtime.dart';
import 'package:cosyncing_client/src/features/attention/controller/attention_inbox_controller.dart';
import 'package:cosyncing_client/src/features/attention/controller/attention_remote_wake_runtime.dart';
import 'package:cosyncing_client/src/features/attention/controller/attention_web_push_runtime.dart';
import 'package:cosyncing_client/src/features/attention/controller/notification_system_controller.dart';
import 'package:cosyncing_client/src/features/attention/model/attention_inbox.dart';
import 'package:cosyncing_client/src/features/attention/view/attention_destination.dart';
import 'package:cosyncing_client/src/features/attention/view/foreground_attention_host.dart';
import 'package:cosyncing_client/src/features/attention/view/notification_onboarding_banner.dart';
import 'package:cosyncing_client/src/features/broker_profiles/controller/broker_profile_manager_controller.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/broker_profiles/provider/broker_profile_providers.dart';
import 'package:cosyncing_client/src/features/connection/controller/saved_server_grouping.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/connection/view/broker_auth_barrier.dart';
import 'package:cosyncing_client/src/features/pairing/controller/installer_pairing_handoff_controller.dart';
import 'package:cosyncing_client/src/features/pairing/view/installer_pairing_startup_barrier.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_artifact_transfer_worker.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_notification_hooks.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/settings/controller/conversation_display_controller.dart';
import 'package:cosyncing_client/src/features/settings/controller/locale_controller.dart';
import 'package:cosyncing_client/src/features/settings/controller/theme_controller.dart';
import 'package:cosyncing_client/src/features/settings/controller/ui_scale_controller.dart';
import 'package:cosyncing_client/src/local/app_database.dart';
import 'package:cosyncing_client/src/platform/android/android_background_connection.dart';
import 'package:cosyncing_client/src/platform/android/android_full_screen.dart';
import 'package:cosyncing_client/src/platform/desktop/desktop_keep_running.dart';
import 'package:cosyncing_client/src/platform/startup/browser_close_protection.dart';
import 'package:cosyncing_client/src/platform/startup/startup_shell.dart';
import 'package:cosyncing_client/src/platform/update/android_client_update.dart';
import 'package:cosyncing_client/src/platform/update/desktop_client_update_provider.dart';
import 'package:cosyncing_client/src/platform/update/local_desktop_updater_provider.dart';
import 'package:cosyncing_client/src/platform/update/web_client_update_provider.dart';
import 'package:cosyncing_client/src/platform/update/web_handoff_bridge.dart';
import 'package:cosyncing_client/src/platform/update/web_handoff_freeze.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

/// Root widget for the cosyncing client.
///
/// Sets up theming and delegates routing to [goRouter].
class App extends ConsumerStatefulWidget {
  /// Creates the root [App] widget.
  ///
  /// [router] defaults to the app-wide [goRouter]; tests pass a fresh one so
  /// navigation state never carries from one test to the next.
  const App({super.key, this.router});

  /// Router override; null uses [goRouter].
  final GoRouter? router;

  @override
  ConsumerState<App> createState() => _AppState();
}

class _AppState extends ConsumerState<App> {
  /// Guards the one-shot browser startup-shell handshake (N3).
  bool _announcedFirstFrame = false;
  Future<void> _attentionNavigationTail = Future<void>.value();
  late final AppLifecycleListener _nativeUpdateLifecycle;

  GoRouter get _router => widget.router ?? goRouter;

  @override
  void initState() {
    super.initState();
    _nativeUpdateLifecycle = AppLifecycleListener(
      onResume: () {
        unawaited(
          ref
              .read(androidClientUpdateControllerProvider.notifier)
              .checkIfStale(),
        );
        unawaited(
          ref
              .read(desktopClientUpdateControllerProvider.notifier)
              .checkIfStale(),
        );
      },
    );
    // N3b: give the participant registry its browser hook before any surface
    // can register. Installing it here — rather than from the first
    // registration — keeps the whole JS-interop dependency in one place and
    // compiles to a no-op on native.
    installWebHandoffBridge();
    // The browser shell in `web/index.html` is removed by this callback and
    // nothing else. A post-frame callback runs after the frame has been built
    // and painted, so real app chrome is on screen before the shell fades;
    // signalling any earlier (loader done, engine ready, runApp returned) would
    // uncover a blank page. Native builds compile this to a no-op.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_announcedFirstFrame) return;
      _announcedFirstFrame = true;
      notifyStartupShellFirstFrame();
      unawaited(_acknowledgeDesktopUpdate());
    });
  }

  Future<void> _acknowledgeDesktopUpdate() async {
    try {
      // App startup health is storage plus the rendered shell, independent of
      // whether any saved broker is online.
      await ref.read(appDatabaseProvider).customSelect('SELECT 1').get();
      if (!mounted) return;
      await ref
          .read(localDesktopUpdaterProvider)
          .acknowledgeStartup(cosyncingClientVersion);
    } on Object {
      // The independent runner records an unconfirmed startup; never claim it
      // succeeded, and never turn a recovery launch into a startup dependency.
    }
  }

  @override
  void dispose() {
    _nativeUpdateLifecycle.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    // The native engine may have completed downloads while this process was
    // gone. Reconcile on mobile startup, before the user starts another task.
    if (!ref.watch(clientIsWebProvider) &&
        (defaultTargetPlatform == TargetPlatform.android ||
            defaultTargetPlatform == TargetPlatform.iOS)) {
      ref.listen(sessionArtifactTransferWorkerProvider, (_, _) {});
    }
    ref
      ..watch(activeBrokerProfileHydrationProvider)
      // Redeems the all-in-one installer's one-shot pairing offer, if this is
      // the first launch after one. Watched rather than awaited: no outcome of
      // it may hold up the first frame.
      ..watch(installerPairingHandoffProvider)
      // Joins servers that earlier installs and pairings saved twice.
      ..watch(savedServerGroupingRuntimeProvider)
      ..watch(attentionFeedRuntimeProvider)
      ..watch(attentionPermissionGrantRuntimeProvider)
      ..watch(desktopKeepRunningRuntimeProvider)
      ..watch(androidBackgroundConnectionRuntimeProvider)
      ..watch(androidFullScreenRuntimeProvider)
      ..watch(attentionRemoteWakeRuntimeProvider)
      ..watch(attentionWebPushRuntimeProvider)
      ..watch(attentionMutationDrainRuntimeProvider)
      ..watch(attentionUnreadBadgeRuntimeProvider)
      ..watch(attentionAutoReadRuntimeProvider)
      ..watch(sessionNotificationLaunchBootstrapProvider)
      ..watch(attentionNotificationChannelConfigurationProvider)
      ..watch(windowsToastGroupMigrationProvider)
      // Native clients check the signed stable release channel without holding
      // the first frame or requiring a broker connection.
      ..watch(androidClientUpdateControllerProvider)
      ..watch(desktopClientUpdateControllerProvider)
      ..listen(sessionNotificationTapPayloadProvider, (_, payload) {
        if (payload == null) return;
        // A tap opens the event's target and marks the event read, which also
        // clears its notification on this device.
        WidgetsBinding.instance.addPostFrameCallback((_) {
          final pendingPayload = ref.read(
            sessionNotificationTapPayloadProvider,
          );
          if (pendingPayload == null) return;
          _openNotificationPayload(pendingPayload);
          ref.read(sessionNotificationTapPayloadProvider.notifier).state = null;
        });
      });

    WidgetsBinding.instance.addPostFrameCallback((_) {
      final pendingPayload = ref.read(sessionNotificationTapPayloadProvider);
      if (pendingPayload == null) return;
      _openNotificationPayload(pendingPayload);
      ref.read(sessionNotificationTapPayloadProvider.notifier).state = null;
    });

    final themeMode =
        ref.watch(themeControllerProvider).valueOrNull ?? kDefaultThemeMode;
    final locale = ref.watch(localeControllerProvider).valueOrNull;
    final uiScale =
        ref.watch(uiScaleControllerProvider).valueOrNull ??
        kDefaultUiScaleSettings;
    final density = uiScale.density.visualDensity;
    final marks =
        ref.watch(
          conversationDisplayControllerProvider.select(
            (display) => display.valueOrNull?.marks,
          ),
        ) ??
        const StateMarkColors();
    // Only whether any tab is open: this widget rebuilds MaterialApp, so it
    // must not rebuild on every tab switch.
    final anySessionOpen = ref.watch(
      openSessionsControllerProvider.select(
        (open) => open.valueOrNull?.isEmpty == false,
      ),
    );
    setBrowserCloseProtection(enabled: anySessionOpen);
    final fontFallback = textFontFallback([
      ?locale,
      ...WidgetsBinding.instance.platformDispatcher.locales,
    ]);
    return MaterialApp.router(
      onGenerateTitle: (context) => AppLocalizations.of(context).appTitle,
      theme: buildAppTheme(
        kAppPalette.light,
        Brightness.light,
        density: density,
        fontFallback: fontFallback,
        marks: marks,
      ),
      darkTheme: buildAppTheme(
        kAppPalette.dark,
        Brightness.dark,
        density: density,
        fontFallback: fontFallback,
        marks: marks,
      ),
      themeMode: themeMode,
      // A theme change applies in one frame. The default 200 ms cross-fade
      // rebuilt every themed widget on every frame of it, retained
      // conversations included, and made switching themes stutter.
      themeAnimationStyle: AnimationStyle.noAnimation,
      locale: locale,
      localizationsDelegates: AppLocalizations.localizationsDelegates,
      supportedLocales: AppLocalizations.supportedLocales,
      // WebHandoffFreeze outermost: during a web-update commit window every
      // pointer and key must be refused, including in dialogs and the global
      // overlay below, or a keystroke typed after this tab agreed to move
      // would be lost with the document (N3b).
      builder: (context, child) => WebHandoffFreeze(
        child: SystemChromeFollowsTheme(
          child: _TextScaleOverride(
            scale: uiScale.textScale,
            // MaterialApp's builder sits above the router Navigator. Install
            // one app-level Overlay so selectable global notices and
            // foreground notifications have the lookup ancestor they require.
            child: _AppRootOverlay(
              router: _router,
              onOpenAttention: () => _router.go(attentionRoute),
              onOpenAttentionEntry: _openForegroundAttention,
              child: child,
            ),
          ),
        ),
      ),
      routerConfig: _router,
    );
  }

  void _openForegroundAttention(AttentionInboxEntry? entry) {
    final action = entry?.event.action;
    final destination = attentionDestination(
      actionKind: action?.kind,
      tool: action?.tool,
      sessionId: action?.sessionId,
    );
    if (entry == null || destination == null) {
      _router.go(attentionRoute);
      return;
    }
    _queueAttentionNavigation(() async {
      // A quota or health page shows the active server, so those need the
      // event's own server as much as a session does.
      await ref
          .read(brokerProfileManagerControllerProvider)
          .setActiveProfile(
            entry.profile.id,
            expectedProfile: entry.profile,
          );
      _router.go(destination);
    });
  }

  void _openNotificationPayload(String payload) {
    unawaited(raiseAppWindowForNotificationTap());
    _queueAttentionNavigation(() async {
      try {
        final decoded = jsonDecode(payload);
        if (decoded is! Map<String, dynamic> ||
            decoded['kind'] != 'attention-event') {
          _router.go(attentionRoute);
          return;
        }
        final profileId = decoded['brokerProfileId'];
        final sourceKey = decoded['brokerScopeKey'];
        if (profileId is! String || sourceKey is! String) {
          _router.go(attentionRoute);
          return;
        }
        final profile = await ref
            .read(brokerProfileRepositoryProvider)
            .getById(profileId);
        if (profile == null ||
            RosterSource.ofProfile(profile).storageKey != sourceKey) {
          _router.go(attentionRoute);
          return;
        }
        await ref
            .read(brokerProfileManagerControllerProvider)
            .setActiveProfile(profile.id, expectedProfile: profile);
        final eventId = decoded['eventId'];
        if (eventId is String) {
          unawaited(_acknowledgeTappedEvent(profile, sourceKey, eventId));
        }
        _openAttentionAction(
          actionKind: decoded['actionKind'] as String?,
          tool: decoded['tool'] as String?,
          sessionId: decoded['sessionId'] as String?,
        );
      } on Object {
        _router.go(attentionRoute);
      }
    });
  }

  Future<void> _acknowledgeTappedEvent(
    BrokerProfile profile,
    String sourceKey,
    String eventId,
  ) async {
    try {
      final events = await ref
          .read(attentionRepositoryProvider)
          .loadEvents(sourceKey);
      final event = events.where((event) => event.id == eventId).firstOrNull;
      if (event == null || event.readAt != null) return;
      await ref
          .read(attentionInboxActionsProvider)
          .acknowledge(AttentionInboxEntry(profile: profile, event: event));
    } on Object {
      // Read state is durable locally; the mutation drain retries the post.
    }
  }

  void _queueAttentionNavigation(Future<void> Function() navigation) {
    _attentionNavigationTail = _attentionNavigationTail
        .then((_) => navigation())
        .catchError((Object _) {
          _router.go(attentionRoute);
        });
  }

  void _openAttentionAction({
    required String? actionKind,
    required String? tool,
    required String? sessionId,
  }) {
    _router.go(
      attentionDestination(
            actionKind: actionKind,
            tool: tool,
            sessionId: sessionId,
          ) ??
          attentionRoute,
    );
  }
}

class _AppRootOverlay extends StatefulWidget {
  const _AppRootOverlay({
    required this.router,
    required this.onOpenAttention,
    required this.onOpenAttentionEntry,
    required this.child,
  });

  final VoidCallback onOpenAttention;
  final ValueChanged<AttentionInboxEntry?> onOpenAttentionEntry;
  final Widget? child;
  final GoRouter router;

  @override
  State<_AppRootOverlay> createState() => _AppRootOverlayState();
}

class _AppRootOverlayState extends State<_AppRootOverlay> {
  late final OverlayEntry _entry = OverlayEntry(builder: _buildEntry);

  @override
  void didUpdateWidget(covariant _AppRootOverlay oldWidget) {
    super.didUpdateWidget(oldWidget);
    _entry.markNeedsBuild();
  }

  bool _hasRoomToOffer(BuildContext context) =>
      MediaQuery.viewInsetsOf(context).bottom == 0 &&
      MediaQuery.sizeOf(context).height >= 500;

  Widget _buildEntry(BuildContext context) {
    return Consumer(
      builder: (context, ref, _) {
        final webUpdate = ref.watch(webClientUpdateProvider).valueOrNull;
        final offerNotifications = ref.watch(
          notificationOnboardingVisibleProvider,
        );
        return Column(
          children: [
            Expanded(
              child: Stack(
                children: [
                  ForegroundAttentionHost(
                    onOpen: widget.onOpenAttention,
                    onOpenEntry: widget.onOpenAttentionEntry,
                    child: InstallerPairingStartupBarrier(
                      child: BrokerAuthBarrier(
                        router: widget.router,
                        child: widget.child,
                      ),
                    ),
                  ),
                  // A failed update handoff remains a transient overlay.
                  if (webUpdate?.handoffFailed ?? false)
                    const _WebClientUpdateBanner(),
                ],
              ),
            ),
            // Reserve space so the offer cannot intercept composer or media
            // controls. It waits while the keyboard or a low window leaves
            // the page no room to give away.
            if (offerNotifications && _hasRoomToOffer(context))
              ColoredBox(
                color: context.tokens.canvas,
                child: const NotificationOnboardingBanner(),
              ),
          ],
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) => Overlay(initialEntries: [_entry]);
}

/// Nonblocking recovery notice for a handoff that really did not land (N3b).
///
/// Never shown for a routine update. By the time this renders, this tab has
/// spent its bounded attempt budget moving itself out of the app scope and
/// coming back to find the previous build still in control — which happens when
/// another Cosyncing tab is frozen, is being edited, or cannot be coordinated
/// with at all. Closing the other tabs is the one thing the user can do, so
/// that is what it says.
class _WebClientUpdateBanner extends StatelessWidget {
  const _WebClientUpdateBanner();

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final tokens = context.tokens;
    final colors = Theme.of(context).colorScheme;
    return SafeArea(
      child: Align(
        alignment: Alignment.topCenter,
        child: Material(
          key: const Key('web-client-update-handoff-failed'),
          color: colors.tertiaryContainer,
          elevation: 2,
          borderRadius: BorderRadius.circular(tokens.radiusMd),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 720),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(
                    Icons.system_update_alt,
                    size: 18,
                    color: colors.onTertiaryContainer,
                  ),
                  const SizedBox(width: 8),
                  Flexible(
                    child: SelectionArea(
                      child: Text(
                        l10n.appUpdateHandoffFailedMessage,
                        style: Theme.of(context).textTheme.bodySmall?.copyWith(
                          color: colors.onTertiaryContainer,
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Applies the user's [UiTextScale] to the whole app.
///
/// A [UiTextScale.system] choice leaves the inherited (OS-driven) [TextScaler]
/// untouched; any other choice pins the app to a fixed factor. Installed once
/// at the [MaterialApp.builder] root so every screen scales together.
class _TextScaleOverride extends StatelessWidget {
  const _TextScaleOverride({required this.scale, required this.child});

  final UiTextScale scale;
  final Widget? child;

  @override
  Widget build(BuildContext context) {
    final body = child ?? const SizedBox.shrink();
    final factor = scale.factor;
    if (factor == null) {
      return body;
    }
    final media = MediaQuery.of(context);
    return MediaQuery(
      data: media.copyWith(textScaler: TextScaler.linear(factor)),
      child: body,
    );
  }
}
