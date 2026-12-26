import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

/// The wide sidebar persists across routes. Keep a pending shortcut bound
/// to the route and explicit tab selection that started it.
bool Function() captureWorkspaceNavigation(
  BuildContext context,
  WidgetRef ref,
) {
  final router = GoRouter.maybeOf(context)?.routerDelegate;
  final route = router?.currentConfiguration;
  final modal = ModalRoute.of(context);
  final tabs = ref.read(openSessionsControllerProvider.notifier);
  final revision = tabs.navigationRevision;
  return () =>
      context.mounted &&
      identical(router?.currentConfiguration, route) &&
      (modal?.isCurrent ?? true) &&
      tabs.navigationRevision == revision;
}

/// One visible layer of a retained session. Its owner knows how to restore
/// the layer without reopening a tab, reloading a document or losing a draft.
typedef SessionLayer = ({Object id, VoidCallback back, VoidCallback forward});

/// PopScope can be invoked on either the root or the branch navigator.
/// Both dispatch to the active tab only. Offstage pages have other keys.
final AutoDisposeProviderFamily<SessionNavigation, SessionDetailKey>
sessionNavigationProvider = Provider.autoDispose
    .family<SessionNavigation, SessionDetailKey>(
      (ref, key) {
        ref.watch(activeBrokerProfileProvider.select(RosterSource.of));
        return SessionNavigation();
      },
    );

/// The detail page and the split each contribute their current Back step.
/// None of this transient state participates in session persistence.
final class SessionNavigation {
  /// Opens Find in the visible chat even if the sidebar has keyboard focus.
  VoidCallback? findInSession;

  /// A tool or document occupying the chat area.
  SessionLayer? detail;

  /// An expanded side pane beside the chat.
  SessionLayer? side;

  /// The innermost step takes precedence over the split.
  SessionLayer? get current => detail ?? side;
}

/// Return from a tool or document to chat, then from chat to Overview.
void backFromSession(WidgetRef ref, SessionDetailKey session) {
  final layer = ref.read(sessionNavigationProvider(session)).current;
  if (layer != null) {
    layer.back();
  } else {
    ref.read(openSessionsControllerProvider.notifier).showOverview();
  }
}
