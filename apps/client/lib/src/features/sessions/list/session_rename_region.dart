import 'dart:async';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_controller.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_harness_logo.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_pane.dart'
    show sessionToolLabel;
import 'package:cosyncing_client/src/features/sessions/list/session_list_presentation.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_pin_actions.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_pins_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_visibility_action.dart';
import 'package:cosyncing_client/src/platform/update/web_handoff_participants.dart';
import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Asks for a new title of a session and sends it to its server.
Future<void> renameSession(
  BuildContext context, {
  required String tool,
  required String sessionId,
  required String title,
}) async {
  final ref = ProviderScope.containerOf(context, listen: false);
  final source = RosterSource.of(ref.read(activeBrokerProfileProvider));
  final l10n = AppLocalizations.of(context);
  if (source == null) {
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(l10n.sessionRenameRequiresServer)));
    return;
  }
  bool current() =>
      context.mounted &&
      RosterSource.of(ref.read(activeBrokerProfileProvider)) == source;
  final next = await WebHandoffParticipants.instance.holdOpen(
    () => showDialog<String>(
      context: context,
      builder: (_) => _RenameDialog(
        initial: knownSessionTitle([title], sessionId: sessionId) ?? '',
      ),
    ),
  );
  if (next == null || !current()) return;
  var message = l10n.sessionRenameRejected;
  try {
    final client = await ref.read(brokerClientProvider.future);
    if (!current()) return;
    if (client == null) {
      message = l10n.sessionRenameRequiresServer;
    } else {
      final result = await client.renameSession(
        tool,
        sessionId,
        next.trim().isEmpty ? null : next.trim(),
      );
      if (!current()) return;
      if (result.ok) {
        final accepted = result.session?.title ?? result.title ?? next.trim();
        final pending = result.session?.titlePending ?? false;
        ref
            .read(sessionListControllerProvider.notifier)
            .renameSessionTitle(tool, sessionId, accepted, pending: pending);
        if (!pending) await ref.read(openSessionsControllerProvider.future);
        if (!current()) return;
        if (!pending) {
          ref
              .read(openSessionsControllerProvider.notifier)
              .renameSessionTitle(tool, sessionId, accepted);
        }
        final provider = sessionDetailControllerProvider(
          SessionDetailKey(tool: tool, sessionId: sessionId),
        );
        if (ref.exists(provider)) {
          ref
              .read(provider.notifier)
              .acceptRenamedTitle(source, accepted, pending: pending);
        }
        message = l10n.sessionRenameSucceeded;
      }
    }
  } on BrokerException {
    message = l10n.sessionRenameRejected;
  } on Object {
    message = l10n.failureLeadRenameSession;
  }
  if (!context.mounted || !current()) return;
  ScaffoldMessenger.of(
    context,
  ).showSnackBar(SnackBar(content: Text(message)));
}

/// What a menu of a session belongs to.
MenuHeading sessionMenuHeading(
  BuildContext context, {
  required String tool,
  required String sessionId,
  required String title,
  String? project,
}) {
  final l10n = AppLocalizations.of(context);
  return MenuHeading(
    title:
        knownSessionTitle([title], sessionId: sessionId) ??
        l10n.sessionDetailTitleUntitled,
    detail: [
      if (project != null && project.isNotEmpty) project,
      sessionToolLabel(l10n, tool),
    ].join(' · '),
    leading: SessionHarnessLogo(tool: tool, size: 18, named: false),
  );
}

/// The menu of an open tab: Rename, then [entries]. Without entries Rename
/// starts at once.
Future<void> showSessionTabMenu(
  BuildContext context, {
  required String tool,
  required String sessionId,
  required String title,
  required List<MenuAction> entries,
  Offset? pointer,
}) async {
  void rename() => unawaited(
    renameSession(context, tool: tool, sessionId: sessionId, title: title),
  );
  if (entries.isEmpty) return rename();
  await showActionMenu(
    context,
    pointer: pointer,
    heading: sessionMenuHeading(
      context,
      tool: tool,
      sessionId: sessionId,
      title: title,
    ),
    actions: [
      MenuAction(
        key: const Key('session-menu-rename'),
        glyph: StrokeGlyph.edit,
        label: AppLocalizations.of(context).sessionDetailRenameTooltip,
        onSelected: rename,
      ),
      ...entries,
    ],
  );
}

/// Rename for tabs; Rename and Hide/Unhide actions for roster rows.
class SessionRenameRegion extends StatelessWidget {
  /// Adds right-click, long-press and accessible rename to [child].
  const SessionRenameRegion({
    required this.tool,
    required this.sessionId,
    required this.title,
    required this.child,
    this.session,
    this.entries,
    super.key,
  });

  /// Owning agent.
  final String tool;

  /// Native session identity.
  final String sessionId;

  /// Known title, before presentation placeholders.
  final String title;

  /// Navigation surface whose normal tap remains unchanged.
  final Widget child;

  /// Roster context of a row; null for a tab.
  final SessionInfo? session;

  /// What else the menu offers, asked for when it opens.
  final List<MenuAction> Function()? entries;

  Future<void> _rename(BuildContext context) => renameSession(
    context,
    tool: tool,
    sessionId: sessionId,
    title: title,
  );

  Future<void> _actions(BuildContext context, [Offset? pointer]) async {
    final info = session;
    final more = entries?.call() ?? const [];
    if (info == null) {
      return showSessionTabMenu(
        context,
        tool: tool,
        sessionId: sessionId,
        title: title,
        entries: more,
        pointer: pointer,
      );
    }
    final l10n = AppLocalizations.of(context);
    final container = ProviderScope.containerOf(context, listen: false);
    final source = RosterSource.of(container.read(activeBrokerProfileProvider));
    final reason = rosterVisibilityDisabledReason(context, info);
    final pins = container.read(sessionPinsProvider);
    final item = RosterPin.session(tool, sessionId);
    final hidden = info.appHidden ?? false;
    // The roster can belong to another server by the time one is chosen.
    VoidCallback here(VoidCallback act) => () {
      if (RosterSource.of(container.read(activeBrokerProfileProvider)) ==
          source) {
        act();
      }
    };
    await showActionMenu(
      context,
      pointer: pointer,
      heading: sessionMenuHeading(
        context,
        tool: tool,
        sessionId: sessionId,
        title: title,
        project:
            info.projectName ??
            info.cwd
                ?.split(RegExp(r'[/\\]'))
                .where((part) => part.isNotEmpty)
                .lastOrNull,
      ),
      actions: [
        ...more,
        if (pins != null)
          MenuAction(
            glyph: StrokeGlyph.pin,
            label: pins.items.contains(item)
                ? l10n.sessionRosterUnpin
                : l10n.sessionRosterPin,
            onSelected: here(() => toggleRosterPin(context, pins, item)),
          ),
        MenuAction(
          glyph: StrokeGlyph.edit,
          label: l10n.sessionDetailRenameTooltip,
          onSelected: here(() => unawaited(_rename(context))),
        ),
        MenuAction(
          glyph: hidden ? StrokeGlyph.show : StrokeGlyph.hide,
          label: hidden ? l10n.sessionUnhide : l10n.sessionHide,
          note: reason,
          onSelected: reason != null
              ? null
              : here(
                  () => unawaited(
                    changeSessionVisibility(context, [info], hidden: !hidden),
                  ),
                ),
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) => Semantics(
    customSemanticsActions: {
      CustomSemanticsAction(
        label: AppLocalizations.of(context).sessionDetailRenameTooltip,
      ): () =>
          unawaited(_rename(context)),
      if (session != null)
        CustomSemanticsAction(
          label: AppLocalizations.of(context).sessionActionsMenu,
        ): () =>
            unawaited(_actions(context)),
    },
    child: CallbackShortcuts(
      bindings: {
        const SingleActivator(LogicalKeyboardKey.contextMenu): () =>
            unawaited(_actions(context)),
        const SingleActivator(LogicalKeyboardKey.f10, shift: true): () =>
            unawaited(_actions(context)),
      },
      child: GestureDetector(
        behavior: HitTestBehavior.translucent,
        onSecondaryTapUp: (details) =>
            unawaited(_actions(context, details.globalPosition)),
        onLongPress: () => unawaited(_actions(context)),
        child: child,
      ),
    ),
  );
}

class _RenameDialog extends StatefulWidget {
  const _RenameDialog({required this.initial});
  final String initial;
  @override
  State<_RenameDialog> createState() => _RenameDialogState();
}

class _RenameDialogState extends State<_RenameDialog> {
  late final _text = TextEditingController(text: widget.initial)
    ..selection = TextSelection(
      baseOffset: 0,
      extentOffset: widget.initial.length,
    );
  bool get _changed => _text.text.trim() != widget.initial.trim();
  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return AlertDialog(
      title: Text(l10n.sessionDetailRenameTooltip),
      content: TextField(
        key: const Key('session-rename-dialog-input'),
        controller: _text,
        autofocus: true,
        decoration: InputDecoration(
          labelText: l10n.sessionDetailRenameFieldLabel,
        ),
        onChanged: (_) => setState(() {}),
        onSubmitted: (_) {
          if (_changed) Navigator.of(context).pop(_text.text);
        },
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: Text(l10n.cancel),
        ),
        TextButton(
          onPressed: _changed
              ? () => Navigator.of(context).pop(_text.text)
              : null,
          child: Text(l10n.save),
        ),
      ],
    );
  }
}
