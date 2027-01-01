import 'package:cosyncing_client/src/design/components.dart';
import 'package:flutter/widgets.dart';

/// What the place of an open session offers.
typedef SessionPlaceActions = ({List<MenuAction> beside, MenuAction closeAll});

/// Gives the menu of an open session what its place among the tabs offers:
/// another session beside it, and closing all tabs.
class SessionPlaceMenu extends InheritedWidget {
  /// Carries [actionsFor] to the sessions in [child].
  const SessionPlaceMenu({
    required this.actionsFor,
    required super.child,
    super.key,
  });

  /// The entries for the open session with this key.
  final SessionPlaceActions Function(String key) actionsFor;

  /// The entries for the session [key], or null outside the workspace. Asked
  /// for when a menu opens, so nothing is rebuilt when they change.
  static SessionPlaceActions? of(BuildContext context, String key) => context
      .getInheritedWidgetOfExactType<SessionPlaceMenu>()
      ?.actionsFor(key);

  @override
  bool updateShouldNotify(SessionPlaceMenu oldWidget) => false;
}
