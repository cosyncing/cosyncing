import 'dart:async';

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/design/window_size_class.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/file_pane_actions.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/file_panes_controller.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/file_tabs_strip.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_pane_key.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Presentation selection, reset when switching broker sources.
final StateProviderFamily<bool, SessionDetailKey> compactFileSelectedProvider =
    StateProvider.family<bool, SessionDetailKey>((ref, session) {
      ref.watch(activeBrokerProfileProvider);
      return false;
    });

/// Leads to a session's files: the open ones where they have no tabs of their
/// own beside the chat, otherwise the folder.
class SessionFilesButton extends ConsumerWidget {
  /// Creates the button for [session].
  const SessionFilesButton({
    required this.session,
    required this.documents,
    required this.reading,
    required this.onRead,
    required this.onBrowse,
    this.browsing = false,
    super.key,
  });

  /// Session owning these documents.
  final SessionDetailKey session;

  /// Whether this button stands for the open documents too.
  final bool documents;

  /// Whether a document currently fills the main body.
  final bool reading;

  /// Whether the session's folder fills it.
  final bool browsing;

  /// Shows the selected document.
  final VoidCallback onRead;

  /// Shows the session's folder.
  final VoidCallback onBrowse;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final loaded = documents ? ref.watch(filePanesControllerProvider) : null;
    final state = loaded == null || loaded.isLoading || loaded.hasError
        ? null
        : loaded.valueOrNull;
    final open =
        state?.forSession(session).where((p) => p is! SessionPanelKey).length ??
        0;
    if (browsing && open == 0) return const SizedBox.shrink();
    final l10n = AppLocalizations.of(context);
    final t = context.tokens;
    final extent = WindowSizeClass.of(context) == WindowSizeClass.compact
        // As high as the session's bar.
        ? const Size(38, 36)
        : const Size.square(32);
    return Tooltip(
      message: l10n.sessionViewFiles,
      excludeFromSemantics: true,
      child: MergeSemantics(
        key: const Key('session-detail-files'),
        child: Semantics(
          label: l10n.sessionViewFiles,
          child: TextButton(
            style: TextButton.styleFrom(
              foregroundColor: t.textSecondary,
              minimumSize: extent,
              fixedSize: open == 0 ? extent : null,
              padding: EdgeInsets.symmetric(horizontal: open == 0 ? 0 : 8),
              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            ),
            onPressed: open == 0
                ? onBrowse
                : () => unawaited(_showOpenFiles(context, ref)),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                StrokeIcon(
                  StrokeGlyph.files,
                  size: MediaQuery.textScalerOf(context).scale(16),
                ),
                if (open > 0) ...[
                  const SizedBox(width: 4),
                  Text(
                    MaterialLocalizations.of(context).formatDecimal(open),
                    style: Theme.of(context).textTheme.labelSmall?.copyWith(
                      color: t.textSecondary,
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }

  /// The open documents: to read, pin or close one.
  Future<void> _showOpenFiles(BuildContext context, WidgetRef ref) {
    final source = RosterSource.of(
      ref.read(activeBrokerProfileProvider),
    )?.storageKey;
    return showAppSheet<void>(
      context,
      builder: (context) => Consumer(
        builder: (context, ref, _) {
          if (RosterSource.of(
                ref.watch(activeBrokerProfileProvider),
              )?.storageKey !=
              source) {
            WidgetsBinding.instance.addPostFrameCallback((_) {
              if (context.mounted) Navigator.pop(context);
            });
            return const SizedBox.shrink();
          }
          return _openFiles(context, ref);
        },
      ),
    );
  }

  Widget _openFiles(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final t = context.tokens;
    final theme = Theme.of(context).textTheme;
    final controller = ref.read(filePanesControllerProvider.notifier);
    final loading = ref.watch(filePanesControllerProvider);
    final current = loading.isLoading || loading.hasError
        ? null
        : loading.valueOrNull;
    final files =
        current?.forSession(session).where((p) => p is! SessionPanelKey) ??
        const <SidePaneKey>[];
    bool pinned(SidePaneKey pane) => current!.pinned.contains(pane.key);
    final loose = files.where((pane) => !pinned(pane)).toList();
    Widget button({
      required String tooltip,
      required Widget icon,
      required VoidCallback onPressed,
    }) => IconButton(
      tooltip: tooltip,
      onPressed: onPressed,
      icon: icon,
      style: IconButton.styleFrom(
        fixedSize: const Size.square(40),
        padding: EdgeInsets.zero,
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
      ),
    );
    Widget row(SidePaneKey pane) {
      final folder = pane is FilePaneKey && pane.path.contains('/')
          ? pane.path.substring(0, pane.path.lastIndexOf('/'))
          : null;
      final chosen = reading && current?.activeFor(session)?.key == pane.key;
      return Material(
        key: ValueKey('open-file-${pane.key}'),
        color: chosen ? t.surface2 : t.surface2.withValues(alpha: 0),
        borderRadius: BorderRadius.circular(t.radiusMd),
        child: InkWell(
          borderRadius: BorderRadius.circular(t.radiusMd),
          onTap: () {
            unawaited(controller.activate(pane));
            Navigator.pop(context);
            onRead();
          },
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 52),
            child: Row(
              children: [
                const SizedBox(width: 12),
                StrokeIcon(
                  StrokeGlyph.file,
                  size: 20,
                  color: t.textSecondary,
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Semantics(
                    selected: chosen,
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          sidePaneLabel(pane, l10n),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: theme.bodyLarge,
                        ),
                        if (folder != null && folder.isNotEmpty)
                          Text(
                            folder,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: theme.bodySmall?.copyWith(
                              color: t.textSecondary,
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
                button(
                  tooltip: pinned(pane) ? l10n.fileUnpin : l10n.filePin,
                  onPressed: () => unawaited(controller.togglePin(pane)),
                  icon: StrokeIcon(
                    pinned(pane) ? StrokeGlyph.pinned : StrokeGlyph.pin,
                    color: pinned(pane) ? t.textPrimary : t.textTertiary,
                  ),
                ),
                button(
                  tooltip: l10n.close,
                  onPressed: () =>
                      unawaited(closeWorkspacePane(context, ref, pane)),
                  icon: StrokeIcon(StrokeGlyph.close, color: t.textTertiary),
                ),
                const SizedBox(width: 4),
              ],
            ),
          ),
        ),
      );
    }

    return SheetList(
      key: const Key('open-files-sheet'),
      children: [
        SheetHeading(
          MenuHeading(title: l10n.fileOpenFiles),
          trailing: loose.isEmpty
              ? null
              : TextButton(
                  key: const Key('open-files-close-all'),
                  // Undo stands below the sheet, so that one goes too.
                  onPressed: () {
                    Navigator.pop(context);
                    unawaited(closeWorkspacePanes(context, ref, loose));
                  },
                  child: Text(l10n.fileCloseAll),
                ),
        ),
        ...files.where(pinned).map(row),
        ...loose.map(row),
        const Padding(
          padding: EdgeInsets.symmetric(horizontal: 12, vertical: 6),
          child: Divider(),
        ),
        SheetAction(
          MenuAction(
            key: const Key('open-files-browse'),
            glyph: StrokeGlyph.folder,
            label: l10n.fileAllOfSession,
            onSelected: onBrowse,
          ),
          onTap: () {
            Navigator.pop(context);
            onBrowse();
          },
        ),
      ],
    );
  }
}
