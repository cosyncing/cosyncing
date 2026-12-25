import 'dart:async';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_controller.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_projection.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Latest local intent, with completion used to order requests for one session.
typedef PendingSessionVisibility = ({
  bool hidden,
  Future<void> settled,
  Set<String> visibleDescendants,
});

/// Overlays broker metadata until the latest visibility request settles.
final StateProvider<Map<String, PendingSessionVisibility>>
sessionVisibilityPendingProvider =
    StateProvider<Map<String, PendingSessionVisibility>>(
      (ref) {
        ref.listen(sessionListControllerProvider, (previous, roster) {
          final notifier = ref.read(sessionVisibilityPendingProvider.notifier);
          final pending = notifier.state;
          if (pending.isEmpty || roster.source == null) return;
          final hiddenRoots = [
            for (final session in roster.sessions)
              if ((session.appHidden ?? false) &&
                  !(session.appHiddenByAncestor ?? false))
                sessionCompositeRosterKey(session),
          ];
          if (hiddenRoots.isEmpty) return;
          final lineage = SessionRosterLineage.build(roster.sessions);
          var changed = false;
          final updated = <String, PendingSessionVisibility>{};
          for (final entry in pending.entries) {
            // Its own preceding Hide is the acknowledgement an Undo expects.
            // Independent hides of other roots must still prune whole subtrees.
            final remaining = [
              for (final key in hiddenRoots)
                if (sessionVisibilityKey(
                      roster.source,
                      lineage.sessionForKey(key)!,
                    ) !=
                    entry.key)
                  key,
            ];
            final explicitlyHidden = <String>{};
            while (remaining.isNotEmpty) {
              final key = remaining.removeLast();
              final session = lineage.sessionForKey(key)!;
              if (!explicitlyHidden.add(
                sessionVisibilityKey(roster.source, session),
              )) {
                continue;
              }
              remaining.addAll(lineage.childKeysOf(key));
            }
            final visible = entry.value.visibleDescendants;
            final retained = visible.difference(explicitlyHidden);
            changed |= retained.length != visible.length;
            updated[entry.key] = (
              hidden: entry.value.hidden,
              settled: entry.value.settled,
              visibleDescendants: retained,
            );
          }
          if (changed) notifier.state = updated;
        });
        return {};
      },
    );

/// Qualifies local visibility by the exact broker and session.
String sessionVisibilityKey(RosterSource? source, SessionInfo info) =>
    '${source?.storageKey}/${info.tool}/${info.id}';

/// Projects local intent without persisting it or inventing a broker revision.
SessionInfo projectPendingSessionVisibility(
  SessionInfo info,
  RosterSource? source,
  Map<String, PendingSessionVisibility> pending,
) {
  final key = sessionVisibilityKey(source, info);
  final intent = pending[key];
  // A completed parent hide can reach the roster while its Undo is queued.
  // Only restore descendants known visible before that hide: inherited broker
  // metadata does not reveal an independent hidden preference underneath it.
  final restoreDescendant =
      intent == null &&
      (info.appHiddenByAncestor ?? false) &&
      pending.values.any(
        (parent) => !parent.hidden && parent.visibleDescendants.contains(key),
      );
  final hidden = intent?.hidden ?? (restoreDescendant ? false : null);
  if (hidden == null || (info.appHidden == hidden && !restoreDescendant)) {
    return info;
  }
  return SessionInfo.fromJson({
    ...info.toJson(),
    'appHidden': hidden,
    if (restoreDescendant) 'appHiddenByAncestor': false,
  });
}

Set<String> _visibleDescendants(
  SessionRosterLineage? lineage,
  RosterSource source,
  SessionInfo info,
) {
  if (lineage == null ||
      (info.appHidden ?? true) ||
      (info.appHiddenByAncestor ?? false)) {
    return {};
  }
  final remaining = [...lineage.childKeysOf(sessionCompositeRosterKey(info))];
  final visible = <String>{};
  while (remaining.isNotEmpty) {
    final key = remaining.removeLast();
    final child = lineage.sessionForKey(key)!;
    if (child.appHidden == false) {
      visible.add(sessionVisibilityKey(source, child));
      remaining.addAll(lineage.childKeysOf(key));
    }
  }
  return visible;
}

/// Shared reason for a disabled visibility action, including older brokers.
String? sessionVisibilityDisabledReason(
  AppLocalizations l10n,
  SessionInfo info, {
  required bool connected,
}) {
  if (!connected) return l10n.sessionVisibilityConnect;
  if (info.appHidden == null) return l10n.sessionVisibilityUnsupported;
  if (info.appHiddenByAncestor ?? false) return l10n.sessionVisibilityParent;
  return null;
}

/// Pictures the action, not the state: an open eye for one that is [hidden].
IconData sessionVisibilityIcon({required bool hidden}) =>
    hidden ? Icons.visibility_outlined : Icons.visibility_off_outlined;

/// Why [info] cannot be hidden or shown from the roster now, or null.
String? rosterVisibilityDisabledReason(BuildContext context, SessionInfo info) {
  final container = ProviderScope.containerOf(context, listen: false);
  return sessionVisibilityDisabledReason(
    AppLocalizations.of(context),
    info,
    connected:
        container.read(sessionListControllerProvider).status !=
            SessionListStatus.error &&
        container.read(brokerClientProvider).valueOrNull != null,
  );
}

/// Hides or shows [sessions], or says in a notice why that is not possible
/// now: a swipe cannot look disabled beforehand.
void requestSessionVisibility(
  BuildContext context,
  List<SessionInfo> sessions, {
  required bool hidden,
}) {
  final reason = rosterVisibilityDisabledReason(context, sessions.first);
  if (reason == null) {
    unawaited(changeSessionVisibility(context, sessions, hidden: hidden));
    return;
  }
  ScaffoldMessenger.of(context)
    ..clearSnackBars()
    ..showSnackBar(SnackBar(content: Text(reason)));
}

/// Shows intent immediately, then persists in order. Never closes a tab.
///
/// [sessions] change together, under one notice and one Undo.
Future<void> changeSessionVisibility(
  BuildContext context,
  List<SessionInfo> sessions, {
  required bool hidden,
}) => _changeVisibility(
  ProviderScope.containerOf(context, listen: false),
  // The drawer's own notices go when it closes; a failure still has to show.
  [
    ScaffoldMessenger.of(context),
    ScaffoldMessenger.of(Navigator.of(context).context),
  ],
  AppLocalizations.of(context),
  sessions,
  hidden: hidden,
  offerUndo: true,
  accessibleNavigation: MediaQuery.accessibleNavigationOf(context),
);

Future<void> _changeVisibility(
  ProviderContainer container,
  List<ScaffoldMessengerState> messengers,
  AppLocalizations l10n,
  List<SessionInfo> sessions, {
  required bool hidden,
  required bool offerUndo,
  required bool accessibleNavigation,
}) async {
  final source = RosterSource.of(container.read(activeBrokerProfileProvider));
  if (source == null) return;
  bool current() =>
      RosterSource.of(container.read(activeBrokerProfileProvider)) == source;
  final pending = container.read(sessionVisibilityPendingProvider);
  final roster = container.read(sessionListControllerProvider);
  final lineage = roster.source == source
      ? SessionRosterLineage.build(roster.sessions)
      : null;
  final changes = <_VisibilityChange>[
    for (final info in sessions)
      if (sessionVisibilityKey(source, info) case final key
          when pending[key]?.hidden != hidden)
        (
          info: info,
          key: key,
          previous: pending[key],
          settled: Completer<void>(),
        ),
  ];
  if (changes.isEmpty) return;
  container.read(sessionVisibilityPendingProvider.notifier).state = {
    ...pending,
    for (final change in changes)
      change.key: (
        hidden: hidden,
        settled: change.settled.future,
        visibleDescendants:
            change.previous?.visibleDescendants ??
            _visibleDescendants(lineage, source, change.info),
      ),
  };
  void notify(SnackBar notice) =>
      messengers.where((messenger) => messenger.mounted).firstOrNull
        ?..clearSnackBars()
        ..showSnackBar(notice);
  final count = changes.length;
  notify(
    SnackBar(
      content: Text(
        count == 1
            ? (hidden ? l10n.sessionHidden : l10n.sessionUnhidden)
            : (hidden ? l10n.sessionsHidden(count) : l10n.sessionsShown(count)),
      ),
      persist: offerUndo && accessibleNavigation,
      showCloseIcon: true,
      action: offerUndo
          ? SnackBarAction(
              label: l10n.sessionVisibilityUndo,
              onPressed: () {
                // SnackBarAction dismisses its notice after this callback. Let
                // that finish before showing Undo's notice: accessible
                // navigation dismisses without an animation.
                scheduleMicrotask(() {
                  if (!current()) return;
                  unawaited(
                    _changeVisibility(
                      container,
                      messengers,
                      l10n,
                      [for (final change in changes) change.info],
                      hidden: !hidden,
                      offerUndo: false,
                      accessibleNavigation: accessibleNavigation,
                    ),
                  );
                });
              },
            )
          : null,
    ),
  );
  // One at a time: the broker rewrites its visibility file for each session.
  var failed = false;
  for (final change in changes) {
    if (!await _saveVisibility(container, source, change, hidden: hidden)) {
      failed = true;
    }
  }
  if (failed && current()) {
    notify(SnackBar(content: Text(l10n.sessionVisibilityFailed)));
  }
}

typedef _VisibilityChange = ({
  SessionInfo info,
  String key,
  PendingSessionVisibility? previous,
  Completer<void> settled,
});

/// Saves one change unless a newer one replaced it. False when it failed and
/// was still wanted.
Future<bool> _saveVisibility(
  ProviderContainer container,
  RosterSource source,
  _VisibilityChange change, {
  required bool hidden,
}) async {
  final (:info, :key, :previous, :settled) = change;
  bool current() =>
      RosterSource.of(container.read(activeBrokerProfileProvider)) == source;
  bool latest() =>
      container.read(sessionVisibilityPendingProvider)[key]?.settled ==
      settled.future;
  try {
    // Undo changes the overlay immediately but waits for the preceding write.
    // Superseded queued intents need no broker round trip of their own.
    if (previous != null) await previous.settled;
    if (!current() || !latest()) return true;
    final client = await container.read(brokerClientProvider.future);
    if (!current() || !latest()) return true;
    if (client == null) throw StateError('No broker client');
    final accepted = await client.setSessionVisibility(
      info.tool,
      info.id,
      hidden: hidden,
    );
    if (!current()) return true;
    container
        .read(sessionListControllerProvider.notifier)
        .acceptSessionVisibility(accepted);
    for (final session in accepted) {
      final provider = sessionDetailControllerProvider(
        SessionDetailKey(tool: session.tool, sessionId: session.id),
      );
      if (container.exists(provider)) {
        container
            .read(provider.notifier)
            .acceptSessionVisibility(source, session);
      }
    }
    return true;
  } on Object {
    return !(current() && latest());
  } finally {
    // Removing the overlay reveals current broker metadata, including activity
    // or visibility received while saving. Never restore an old whole row.
    if (latest()) {
      container.read(sessionVisibilityPendingProvider.notifier).state = {
        ...container.read(sessionVisibilityPendingProvider),
      }..remove(key);
    }
    settled.complete();
  }
}

/// The same visibility action above Detach in Status.
class SessionVisibilityTile extends ConsumerWidget {
  /// Broker-owned visibility action for the current session.
  const SessionVisibilityTile({
    required this.session,
    required this.connected,
    super.key,
  });

  /// Current session metadata.
  final SessionInfo session;

  /// Whether this broker connection permits visibility changes.
  final bool connected;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final source = RosterSource.of(ref.watch(activeBrokerProfileProvider));
    final info = projectPendingSessionVisibility(
      session,
      source,
      ref.watch(sessionVisibilityPendingProvider),
    );
    final reason = sessionVisibilityDisabledReason(
      l10n,
      info,
      connected: connected,
    );
    return ListTile(
      key: const Key('session-detail-hide-button'),
      leading: Icon(
        sessionVisibilityIcon(hidden: info.appHidden ?? false),
        size: 18,
      ),
      title: Text(
        info.appHidden ?? false ? l10n.sessionUnhide : l10n.sessionHide,
      ),
      subtitle: reason == null ? null : Text(reason),
      enabled: reason == null,
      onTap: reason != null
          ? null
          : () => unawaited(
              changeSessionVisibility(
                context,
                [info],
                hidden: info.appHidden != true,
              ),
            ),
    );
  }
}
