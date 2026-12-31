import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:flutter/material.dart';

/// A page lying on the workspace's grey plane: a session below its tabs, the
/// files beside it, or a destination such as Settings.
class WorkspaceSheet extends StatelessWidget {
  /// Lays [child] on the plane.
  const WorkspaceSheet({
    required this.child,
    this.leading = false,
    this.trailing = false,
    this.flat = false,
    super.key,
  });

  /// The page.
  final Widget child;

  /// Whether the plane goes on before the sheet, so that its first corner is
  /// round and it has an edge there.
  final bool leading;

  /// Whether the far corner is round too: a sheet as wide as the screen.
  final bool trailing;

  /// Whether [child] is the plane itself, for a page that lays its own sheets.
  /// The same widgets stay around it, so it keeps its state when this changes.
  final bool flat;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final radius = Radius.circular(tokens.radiusLg);
    final corners = BorderRadiusDirectional.only(
      topStart: leading && !flat ? radius : Radius.zero,
      topEnd: trailing && !flat ? radius : Radius.zero,
    );
    final edge = BorderSide(color: tokens.separator);
    final side = leading && !trailing && !flat;
    return ClipRRect(
      borderRadius: corners,
      clipBehavior: flat ? Clip.none : Clip.antiAlias,
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: flat ? tokens.sidebar : tokens.canvas,
          border: BorderDirectional(
            top: flat ? BorderSide.none : edge,
            start: side ? edge : BorderSide.none,
          ),
          borderRadius: flat ? null : corners,
        ),
        child: Padding(
          padding: EdgeInsetsDirectional.only(
            top: flat ? 0 : 1,
            start: side ? 1 : 0,
          ),
          child: child,
        ),
      ),
    );
  }
}
