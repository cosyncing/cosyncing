import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_status_mark.dart';
import 'package:cosyncing_client/src/features/usage/view/usage_agent_logo.dart';
import 'package:flutter/material.dart';

/// Original harness artwork, with adapter aliases resolved independently of
/// usage-source support. A session's state sits in the corner of its logo, so
/// the rest of a row belongs to the title.
class SessionHarnessLogo extends StatelessWidget {
  /// Creates an unboxed harness mark.
  const SessionHarnessLogo({
    required this.tool,
    this.size = 14,
    this.tooltip = true,
    this.named = true,
    this.status = SessionStatus.idle,
    this.ready = false,
    this.readyKey,
    super.key,
  });

  /// Session adapter identity.
  final String tool;

  /// Artwork edge length in logical pixels.
  final double size;

  /// Whether hovering names the harness. A roster row already names it in its
  /// own tooltip, so its logo does not need a second one per row.
  final bool tooltip;

  /// Whether the harness is announced. A tab is announced by its title.
  final bool named;

  /// The state to show in the corner; idle shows none.
  final SessionStatus status;

  /// Whether a finished answer has not been read.
  final bool ready;

  /// Key of the mark while it says that an answer has not been read.
  final Key? readyKey;

  @override
  Widget build(BuildContext context) {
    final id = switch (tool.toLowerCase()) {
      'pi' => 'pi_agent',
      'kilo' => 'kilocode',
      'agy' => 'antigravity_cli',
      'gemini' => 'gemini_cli',
      _ => tool.toLowerCase(),
    };
    final l10n = AppLocalizations.of(context);
    final label = switch (tool.toLowerCase()) {
      'claude' => l10n.sessionRosterAgentClaude,
      'codex' => l10n.sessionRosterAgentCodex,
      'opencode' => l10n.sessionRosterAgentOpenCode,
      'pi' => l10n.sessionRosterAgentPi,
      'omp' => l10n.sessionRosterAgentOmp,
      'reasonix' => l10n.sessionRosterAgentReasonix,
      'grok' => l10n.sessionRosterAgentGrok,
      'cline' => l10n.sessionRosterAgentCline,
      'kilo' => l10n.sessionRosterAgentKilo,
      'agy' => l10n.sessionRosterAgentAntigravity,
      _ => tool,
    };
    Widget logo = UsageAgentLogo(tool: id, size: size);
    logo = named
        ? Semantics(image: true, label: label, child: logo)
        : ExcludeSemantics(child: logo);
    if (tooltip) {
      logo = Tooltip(message: label, excludeFromSemantics: !named, child: logo);
    }
    final idle = status == SessionStatus.idle;
    if (idle && !ready) return logo;
    final mark = sessionMark(context, status, ready: ready);
    return MarkedPicture(
      size: size,
      shape: mark.shape,
      color: mark.color,
      label: mark.label,
      markKey: idle ? readyKey : null,
      child: logo,
    );
  }
}
