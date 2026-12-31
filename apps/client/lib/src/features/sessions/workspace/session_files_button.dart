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

IconData _pinIcon(bool pinned) =>
    pinned ? Icons.push_pin : Icons.push_pin_outlined;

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
    super.key,
  });

  /// Session owning these documents.
  final SessionDetailKey session;

  /// Whether this button stands for the open documents too.
  final bool documents;

  /// Whether a document currently fills the main body.
  final bool reading;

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
    final l10n = AppLocalizations.of(context);
    final t = context.tokens;
    final extent = WindowSizeClass.of(context) == WindowSizeClass.compact
        ? 40.0
        : 32.0;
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
              minimumSize: Size.square(extent),
              fixedSize: open == 0 ? Size.square(extent) : null,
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

  /// The open documents: to read one, and to order, pin or close them.
  Future<void> _showOpenFiles(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final t = context.tokens;
    final controller = ref.read(filePanesControllerProvider.notifier);
    final source = RosterSource.of(
      ref.read(activeBrokerProfileProvider),
    )?.storageKey;
    return showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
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
          final loading = ref.watch(
            filePanesControllerProvider,
          );
          final current = loading.isLoading || loading.hasError
              ? null
              : loading.valueOrNull;
          final files =
              current
                  ?.forSession(session)
                  .where((p) => p is! SessionPanelKey)
                  .toList() ??
              [];
          final pinned = files
              .where((p) => current!.pinned.contains(p.key))
              .toList();
          final unpinned = files
              .where((p) => !current!.pinned.contains(p.key))
              .toList();
          final arranged = [...pinned, ...unpinned];
          void move(SidePaneKey pane, int direction) {
            final group = current!.pinned.contains(pane.key)
                ? pinned
                : unpinned;
            final index = group.indexOf(pane);
            final target = index + direction;
            if (target < 0 || target >= group.length) return;
            final all = current.forSession(session);
            final from = all.indexOf(pane);
            final to = all.indexOf(group[target]);
            unawaited(
              controller.reorder(
                session,
                from,
                to,
              ),
            );
          }

          return SafeArea(
            child: ConstrainedBox(
              constraints: BoxConstraints(
                maxHeight: MediaQuery.sizeOf(context).height * .7,
              ),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  ListTile(
                    title: Text(l10n.fileManage),
                    trailing: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        PopupMenuButton<bool>(
                          key: const Key(
                            'compact-file-actions',
                          ),
                          tooltip: l10n.fileManage,
                          icon: const Icon(Icons.more_vert),
                          onSelected: (othersOnly) {
                            final active = current?.activeFor(session)?.key;
                            final closing = unpinned
                                .where(
                                  (p) => !othersOnly || p.key != active,
                                )
                                .toList();
                            Navigator.pop(context);
                            unawaited(
                              closeWorkspacePanes(
                                context,
                                ref,
                                closing,
                              ),
                            );
                          },
                          itemBuilder: (context) => [
                            PopupMenuItem(
                              value: true,
                              child: Text(l10n.fileCloseOthers),
                            ),
                            PopupMenuItem(
                              value: false,
                              child: Text(
                                l10n.fileCloseUnpinned,
                              ),
                            ),
                          ],
                        ),
                        IconButton(
                          tooltip: l10n.close,
                          key: const Key('compact-files-close'),
                          onPressed: () => Navigator.pop(context),
                          icon: const Icon(Icons.close),
                        ),
                      ],
                    ),
                  ),
                  ListTile(
                    leading: const Icon(Icons.folder_open),
                    title: Text(l10n.sessionViewFiles),
                    onTap: () {
                      Navigator.pop(context);
                      onBrowse();
                    },
                  ),
                  Flexible(
                    child: ListView(
                      shrinkWrap: true,
                      children: [
                        for (final pane in arranged) ...[
                          if (pane == pinned.firstOrNull)
                            SectionHeader(
                              l10n.filePinned,
                              padding: const EdgeInsets.fromLTRB(
                                16,
                                8,
                                16,
                                4,
                              ),
                            ),
                          if (pane == unpinned.firstOrNull)
                            SectionHeader(
                              l10n.fileOtherOpen,
                              padding: const EdgeInsets.fromLTRB(
                                16,
                                8,
                                16,
                                4,
                              ),
                            ),
                          ListTile(
                            selected:
                                reading &&
                                current?.activeFor(session)?.key == pane.key,
                            title: Text(
                              sidePaneLabel(pane, l10n),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                            subtitle: pane is FilePaneKey
                                ? Text(
                                    pane.path,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                  )
                                : null,
                            onTap: () {
                              unawaited(
                                controller.activate(pane),
                              );
                              Navigator.pop(context);
                              onRead();
                            },
                            trailing: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                IconButton(
                                  tooltip:
                                      current!.pinned.contains(
                                        pane.key,
                                      )
                                      ? l10n.fileUnpin
                                      : l10n.filePin,
                                  icon: Icon(
                                    _pinIcon(
                                      current.pinned.contains(
                                        pane.key,
                                      ),
                                    ),
                                    color: t.textSecondary,
                                    size: 18,
                                  ),
                                  onPressed: () => unawaited(
                                    controller.togglePin(pane),
                                  ),
                                ),
                                PopupMenuButton<int>(
                                  tooltip: l10n.fileManage,
                                  icon: const Icon(
                                    Icons.more_vert,
                                    size: 18,
                                  ),
                                  onSelected: (direction) =>
                                      move(pane, direction),
                                  itemBuilder: (context) {
                                    final group =
                                        current.pinned.contains(
                                          pane.key,
                                        )
                                        ? pinned
                                        : unpinned;
                                    final index = group.indexOf(
                                      pane,
                                    );
                                    return [
                                      PopupMenuItem(
                                        value: -1,
                                        enabled: index > 0,
                                        child: Text(
                                          l10n.fileMoveEarlier,
                                        ),
                                      ),
                                      PopupMenuItem(
                                        value: 1,
                                        enabled: index < group.length - 1,
                                        child: Text(
                                          l10n.fileMoveLater,
                                        ),
                                      ),
                                    ];
                                  },
                                ),
                                IconButton(
                                  tooltip: l10n.close,
                                  icon: const Icon(
                                    Icons.close,
                                    size: 18,
                                  ),
                                  onPressed: () => unawaited(
                                    closeWorkspacePane(
                                      context,
                                      ref,
                                      pane,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                ],
              ),
            ),
          );
        },
      ),
    );
  }
}
