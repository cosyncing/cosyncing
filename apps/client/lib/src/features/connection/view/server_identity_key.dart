import 'package:cosyncing_client/src/design/app_fonts.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:flutter/material.dart';

/// A server's identity key, grouped in fours so two copies can be compared
/// by eye. The exact key stays selectable.
class ServerIdentityKey extends StatelessWidget {
  /// Shows [publicKey] for comparison.
  const ServerIdentityKey(this.publicKey, {super.key});

  /// The identity key the server proved for the address.
  final String publicKey;

  /// [key] split into space-separated groups of four characters.
  static String grouped(String key) => [
    for (var at = 0; at < key.length; at += 4)
      key.substring(at, at + 4 > key.length ? key.length : at + 4),
  ].join(' ');

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 8),
      decoration: BoxDecoration(
        color: tokens.surface2,
        borderRadius: BorderRadius.circular(tokens.radiusSm),
      ),
      child: Tooltip(
        message: publicKey,
        child: SelectableText(
          grouped(publicKey),
          style: Theme.of(context).textTheme.bodySmall?.copyWith(
            color: tokens.textPrimary,
            fontFamily: kMonoFontFamily,
            fontFamilyFallback: kMonoFontFallback,
            height: 1.5,
          ),
        ),
      ),
    );
  }
}
