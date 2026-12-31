import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/design/state_mark_colors.dart';
import 'package:flutter/material.dart';

/// How a session's status is drawn, the same on every surface: a dot while it
/// works, a question mark when it needs input, and a dot of another color for
/// a finished answer nobody has read. A running or waiting session shows that,
/// even when an earlier answer is unread.
({StatusMarkShape shape, Color? color, String label}) sessionMark(
  BuildContext context,
  SessionStatus status, {
  bool ready = false,
}) {
  final l10n = AppLocalizations.of(context);
  final colors = StateMarkColors.of(context);
  return switch (status) {
    SessionStatus.working => (
      shape: StatusMarkShape.dot,
      color: colors.working.resolve(context),
      label: l10n.sessionRosterStatusWorking,
    ),
    SessionStatus.needsInput => (
      shape: StatusMarkShape.question,
      color: colors.needsInput.resolve(context),
      label: l10n.sessionRosterStatusNeedsInput,
    ),
    SessionStatus.idle when ready => (
      shape: StatusMarkShape.dot,
      color: colors.ready.resolve(context),
      label: l10n.sessionRosterReadyToReview,
    ),
    SessionStatus.idle => (
      shape: StatusMarkShape.rest,
      color: context.tokens.statusIdle,
      label: l10n.sessionRosterStatusIdle,
    ),
  };
}

/// A session's status where no agent logo carries it (see
/// `SessionHarnessLogo`): the glyph alone, or with its name.
class SessionStatusMark extends StatelessWidget {
  /// Creates the mark for [status].
  const SessionStatusMark(
    this.status, {
    this.ready = false,
    this.showLabel = false,
    this.size = 16,
    super.key,
  });

  /// The status to show.
  final SessionStatus status;

  /// Whether a finished answer has not been read.
  final bool ready;

  /// Whether the label is drawn beside the glyph.
  final bool showLabel;

  /// Edge length of the glyph.
  final double size;

  @override
  Widget build(BuildContext context) {
    final mark = sessionMark(context, status, ready: ready);
    return StatusMark(
      shape: mark.shape,
      color: mark.color,
      label: mark.label,
      showLabel: showLabel,
      size: size,
    );
  }
}
