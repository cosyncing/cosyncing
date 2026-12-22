import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:flutter/material.dart';

/// Two independent scopes share the same control in Overview and the roster.
class ServerScopeSelector extends StatelessWidget {
  /// Creates a server scope control.
  const ServerScopeSelector({
    required this.all,
    required this.onChanged,
    this.compact = false,
    super.key,
  });

  /// Whether all servers are selected.
  final bool all;

  /// Switch just this section to the requested scope.
  final ValueChanged<bool> onChanged;

  /// Overview's page header form, only as wide as its labels.
  final bool compact;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final l = AppLocalizations.of(context);
    final radius = BorderRadius.circular(tokens.radiusMd);
    final scope = compact ? 'usage' : 'roster';
    if (compact) {
      final touch = switch (Theme.of(context).platform) {
        TargetPlatform.android ||
        TargetPlatform.iOS ||
        TargetPlatform.fuchsia => true,
        _ => false,
      };
      // The track is slimmer than the touch target around it.
      final inset = EdgeInsets.symmetric(vertical: touch ? 4 : 0);
      return Material(
        type: MaterialType.transparency,
        child: Stack(
          children: [
            Positioned.fill(
              child: Padding(
                padding: inset,
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    color: tokens.surface2,
                    borderRadius: radius,
                  ),
                ),
              ),
            ),
            Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                for (final value in [false, true])
                  // Large text wraps instead of leaving a narrow phone.
                  Flexible(
                    child: Semantics(
                      selected: all == value,
                      button: true,
                      child: InkWell(
                        key: Key('$scope-scope-${value ? 'all' : 'current'}'),
                        borderRadius: radius,
                        onTap: () => onChanged(value),
                        child: Padding(
                          padding: inset,
                          child: Container(
                            constraints: const BoxConstraints(minHeight: 32),
                            padding: const EdgeInsets.symmetric(
                              horizontal: 12,
                              vertical: 4,
                            ),
                            decoration: BoxDecoration(
                              color: value == all ? tokens.accentSurface : null,
                              borderRadius: radius,
                            ),
                            child: Center(
                              widthFactor: 1,
                              heightFactor: 1,
                              child: Text(
                                value ? l.serverScopeAll : l.serverScopeCurrent,
                                textAlign: TextAlign.center,
                                style: Theme.of(context).textTheme.labelMedium
                                    ?.copyWith(
                                      color: value == all
                                          ? tokens.textPrimary
                                          : tokens.textSecondary,
                                    ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          ],
        ),
      );
    }
    return Material(
      color: tokens.surface2,
      borderRadius: radius,
      child: Row(
        children: [
          for (final value in [false, true])
            Expanded(
              child: Semantics(
                selected: all == value,
                button: true,
                child: Material(
                  borderRadius: radius,
                  color: value == all
                      ? tokens.accentSurface
                      : Colors.transparent,
                  child: InkWell(
                    key: Key(
                      '$scope-scope-${value ? 'all' : 'current'}',
                    ),
                    borderRadius: radius,
                    onTap: () => onChanged(value),
                    child: Container(
                      alignment: Alignment.center,
                      constraints: const BoxConstraints(minHeight: 40),
                      padding: const EdgeInsets.symmetric(
                        horizontal: 4,
                        vertical: 4,
                      ),
                      child: Text(
                        value ? l.serverScopeAll : l.serverScopeCurrent,
                        style: Theme.of(context).textTheme.labelMedium
                            ?.copyWith(
                              color: value == all
                                  ? tokens.textPrimary
                                  : tokens.textSecondary,
                            ),
                        textAlign: TextAlign.center,
                      ),
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}
