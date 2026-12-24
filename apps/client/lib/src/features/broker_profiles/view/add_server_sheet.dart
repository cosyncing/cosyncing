import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/app/router/app_routes.dart';
import 'package:cosyncing_client/src/design/app_fonts.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

/// The server command every locale names verbatim in its pairing guidance.
const String pairCommandLiteral = 'cosy pair';

/// Renders [text] with [pairCommandLiteral] set as code, so the command reads
/// as something to type rather than prose. Text without it is unchanged.
Widget textWithPairCommand(BuildContext context, String text, {Key? key}) {
  final at = text.indexOf(pairCommandLiteral);
  if (at < 0) return Text(text, key: key);
  return Text.rich(
    key: key,
    TextSpan(
      children: [
        TextSpan(text: text.substring(0, at)),
        TextSpan(
          text: pairCommandLiteral,
          style: TextStyle(
            fontFamily: kMonoFontFamily,
            fontFamilyFallback: kMonoFontFallback,
            color: context.tokens.textPrimary,
          ),
        ),
        TextSpan(text: text.substring(at + pairCommandLiteral.length)),
      ],
    ),
  );
}

/// Asks how to add a server — connect directly, or pair this device — and
/// opens that flow. Shared by Settings → Servers and the sidebar's server
/// switcher so both offer the same two ways in.
Future<void> showAddServerChoices(BuildContext context) async {
  final l10n = AppLocalizations.of(context);
  final choice = await showModalBottomSheet<_AddServerChoice>(
    context: context,
    showDragHandle: true,
    builder: (context) => SafeArea(
      child: ListView(
        shrinkWrap: true,
        padding: const EdgeInsets.only(bottom: 12),
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
            child: Text(
              l10n.serversAddTitle,
              key: const Key('servers-add-title'),
              style: Theme.of(context).textTheme.titleMedium,
            ),
          ),
          ListTile(
            key: const Key('servers-add-pair'),
            leading: const Icon(Icons.qr_code_scanner),
            title: Text(l10n.connectionPairTitle),
            subtitle: textWithPairCommand(context, l10n.connectionPairBody),
            onTap: () => Navigator.pop(context, _AddServerChoice.pair),
          ),
          const Divider(height: 12, indent: 52, endIndent: 16),
          ListTile(
            key: const Key('servers-add-direct'),
            leading: const Icon(Icons.link),
            title: Text(l10n.connectionDirectTitle),
            subtitle: Text(l10n.connectionDirectBody),
            onTap: () => Navigator.pop(context, _AddServerChoice.direct),
          ),
        ],
      ),
    ),
  );
  if (!context.mounted || choice == null) return;
  await context.push(
    choice == _AddServerChoice.direct ? connectionAddressRoute : pairingRoute,
  );
}

enum _AddServerChoice { direct, pair }
