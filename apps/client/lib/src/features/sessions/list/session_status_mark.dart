import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:flutter/material.dart';

/// A session's status as one glyph, the same on every surface.
///
/// Working is three moving dots and Needs input a filled question mark. Dense
/// rows and tabs show the glyph alone, with the label as tooltip and
/// accessible name; [showLabel] writes it out where there is room.
class SessionStatusMark extends StatelessWidget {
  /// Creates the mark for [status].
  const SessionStatusMark(
    this.status, {
    this.showLabel = false,
    this.animate = true,
    this.size = 16,
    super.key,
  });

  /// The status to show.
  final SessionStatus status;

  /// Whether the label is drawn beside the glyph.
  final bool showLabel;

  /// Whether the working dots may move.
  final bool animate;

  /// Edge length of the glyph.
  final double size;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final (shape, label, color) = switch (status) {
      SessionStatus.working => (
        StatusMarkShape.activity,
        l10n.sessionRosterStatusWorking,
        tokens.statusWorking,
      ),
      SessionStatus.needsInput => (
        StatusMarkShape.question,
        l10n.sessionRosterStatusNeedsInput,
        tokens.statusNeedsInput,
      ),
      SessionStatus.idle => (
        StatusMarkShape.rest,
        l10n.sessionRosterStatusIdle,
        tokens.statusIdle,
      ),
    };
    return StatusMark(
      shape: shape,
      color: color,
      label: label,
      showLabel: showLabel,
      animate: animate,
      size: size,
    );
  }
}
