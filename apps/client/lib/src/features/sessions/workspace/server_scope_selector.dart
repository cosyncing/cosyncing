import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:flutter/material.dart';

/// Two independent scopes share the same control in Overview and the roster.
class ServerScopeSelector extends StatelessWidget {
  /// Creates a server scope control.
  const ServerScopeSelector({
    required this.all,
    required this.onChanged,
    this.usage = false,
    super.key,
  });

  /// Whether all servers are selected.
  final bool all;

  /// Switch just this section to the requested scope.
  final ValueChanged<bool> onChanged;

  /// Usage is limited to reporting servers.
  final bool usage;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final l = AppLocalizations.of(context);
    final radius = BorderRadius.circular(tokens.radiusMd);
    final scope = usage ? 'usage' : 'roster';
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
                        !value
                            ? l.serverScopeCurrent
                            : usage
                            ? l.serverScopeLive
                            : l.serverScopeAll,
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
