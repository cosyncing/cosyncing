import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:flutter/material.dart';

/// [text] with the part of a search in [match] set off from the rest.
TextSpan matchedText(BuildContext context, String text, TextRange match) =>
    TextSpan(
      children: [
        TextSpan(text: match.textBefore(text)),
        TextSpan(
          text: match.textInside(text),
          style: TextStyle(
            color: context.tokens.textPrimary,
            backgroundColor: context.tokens.accentSurface,
            fontWeight: FontWeight.w700,
          ),
        ),
        TextSpan(text: match.textAfter(text)),
      ],
    );
