import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:flutter/material.dart';

/// Two independent scopes share the same control in Overview and the roster.
///
/// Weight and color distinguish the selected scope on the surrounding surface.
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
    final scope = compact ? 'usage' : 'roster';
    final touch = switch (Theme.of(context).platform) {
      TargetPlatform.android ||
      TargetPlatform.iOS ||
      TargetPlatform.fuchsia => true,
      _ => false,
    };
    final label = Theme.of(context).textTheme.labelMedium;
    return Material(
      type: MaterialType.transparency,
      child: Row(
        mainAxisSize: compact ? MainAxisSize.min : MainAxisSize.max,
        children: [
          for (final value in [false, true])
            Flexible(
              fit: compact ? FlexFit.loose : FlexFit.tight,
              child: Semantics(
                selected: all == value,
                button: true,
                child: InkWell(
                  key: Key('$scope-scope-${value ? 'all' : 'current'}'),
                  onTap: () => onChanged(value),
                  borderRadius: BorderRadius.circular(tokens.radiusMd),
                  hoverColor: tokens.sidebarFill,
                  child: Container(
                    constraints: BoxConstraints(
                      minHeight: compact && !touch ? 32 : 40,
                    ),
                    padding: EdgeInsets.symmetric(
                      horizontal: compact ? 12 : 4,
                      vertical: 4,
                    ),
                    child: Center(
                      widthFactor: compact ? 1 : null,
                      heightFactor: 1,
                      child: Text(
                        value ? l.serverScopeAll : l.serverScopeCurrent,
                        textAlign: TextAlign.center,
                        style: label?.copyWith(
                          color: all == value
                              ? tokens.textPrimary
                              : tokens.textSecondary,
                          fontWeight: all == value
                              ? FontWeight.w700
                              : FontWeight.w400,
                        ),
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
