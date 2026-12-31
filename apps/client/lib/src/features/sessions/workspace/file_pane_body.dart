import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_html_handoff.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_open_with.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_renderers.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_viewer_pane.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/html_document_storage.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_file_browser.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/session_quote.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/file_pane_actions.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/file_pane_view_memory.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/file_panes_controller.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/workspace_pane_key.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Where a file pane should land, when a mention carried a line.
///
/// Keyed by [FilePaneKey.key] and deliberately not part of the key itself: an
/// anchor is a property of the navigation that opened the tab, not of the tab.
/// Reopening the workspace restores the file, not the jump — which is also why
/// this is never persisted.
final filePaneAnchorProvider = StateProvider<Map<String, int>>((ref) {
  ref.watch(activeBrokerProfileProvider);
  return {};
});

/// A resolved transcript reference hands its existing bounded read to the pane.
/// Entries are consumed once; Retry always performs a fresh read.
final Provider<Map<String, SessionFilePreview>> filePanePreviewHandoffProvider =
    Provider((ref) {
      ref.watch(activeBrokerProfileProvider);
      return {};
    });

/// One file pane's own read.
///
/// Deliberately not the browser notifier's `state.preview`. That holds exactly
/// one preview at a time, so a second pane showing a second file would
/// overwrite the first one's — and the Files slot and the file pane would
/// fight over it every time either opened something. A pane's read is a fact
/// about its own path, so it gets its own provider keyed by the pane.
final AutoDisposeFutureProviderFamily<FileViewerContent, FilePaneKey>
filePaneReadProvider = FutureProvider.autoDispose
    .family<FileViewerContent, FilePaneKey>((ref, pane) async {
      final handoff = ref.read(filePanePreviewHandoffProvider).remove(pane.key);
      if (handoff != null) {
        return FileViewerSource(
          preview: SessionFilePreview(
            path: handoff.path,
            displayName: handoff.displayName,
            mimeType: handoff.mimeType,
            size: handoff.size,
            limit: handoff.limit,
            truncated: handoff.truncated,
            text: handoff.text,
            media: handoff.media,
          ),
        );
      }
      final displayName = pane.path.split('/').last;
      final repository = await ref.watch(
        sessionFileBrowserRepositoryProvider.future,
      );
      if (repository == null) {
        // No connection is not a closed gate, but from the pane's side both
        // are "this file cannot be read right now". An empty explanation means
        // the read had none to give; the widget supplies localized copy,
        // because a provider has no BuildContext to translate with.
        return FileViewerGateClosed(
          path: pane.path,
          displayName: displayName,
          explanation: '',
        );
      }

      final media = sessionMediaPreview(repository, pane.session, pane.path, 0);
      if (media != null) return FileViewerSource(preview: media);
      final FsReadResult read;
      try {
        read = await readSessionFilePreview(
          repository,
          pane.session,
          path: pane.path,
        );
      } on BrokerException catch (e) {
        // Keyed on the broker's error code, not the status: NOT_FOUND on a
        // nested path is this file having moved or been deleted since the tab
        // opened, while the gate being shut is a different fact and must not
        // read as the same thing.
        return switch (e.error?.code) {
          'NOT_FOUND' => FileViewerGone(
            path: pane.path,
            displayName: displayName,
          ),
          _ => FileViewerGateClosed(
            path: pane.path,
            displayName: displayName,
            explanation: e.message,
          ),
        };
      }

      if (!isPreviewableRead(read)) {
        return FileViewerUnsupported(
          path: pane.path,
          displayName: displayName,
          typeLabel: read.mimeType ?? '',
          size: read.size,
        );
      }

      return FileViewerSource(
        preview: SessionFilePreview(
          path: read.path,
          displayName: displayName,
          mimeType: read.mimeType,
          size: read.size,
          limit: read.limit,
          truncated: read.truncated,
          text: decodeSessionFileReadText(read),
        ),
      );
    });

/// The body of the workspace's second pane: one file, read on its own.
class WorkspaceFilePaneBody extends ConsumerWidget {
  /// Shows [pane].
  const WorkspaceFilePaneBody({
    required this.pane,
    required this.sessionLabel,
    super.key,
  });

  /// Which file this pane holds.
  final FilePaneKey pane;

  /// How the owning session is named in the header, already resolved.
  ///
  /// Passed in rather than derived here: the name lives in the opened-sessions
  /// working set, and a pane that looked it up itself would be a second place
  /// for the app to decide what a session is called.
  final String sessionLabel;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final displayName = pane.path.split('/').last;
    final read = ref.watch(filePaneReadProvider(pane));
    final anchor = ref.watch(filePaneAnchorProvider)[pane.key];
    final content = read.when(
      data: (content) => switch (content) {
        FileViewerGateClosed(explanation: '') => FileViewerGateClosed(
          path: content.path,
          displayName: content.displayName,
          explanation: l10n.sessionFilesRemoteDisabled,
        ),
        FileViewerSource(:final preview) when anchor != null =>
          FileViewerSource(
            preview: SessionFilePreview(
              path: preview.path,
              displayName: preview.displayName,
              mimeType: preview.mimeType,
              size: preview.size,
              limit: preview.limit,
              truncated: preview.truncated,
              text: preview.text,
              media: preview.media,
              anchorLine: anchor,
            ),
          ),
        _ => content,
      },
      // A retry is a re-read, not a state: the loading skeleton is what the
      // pane shows while one is in flight, exactly as on a first open.
      loading: () =>
          FileViewerReading(path: pane.path, displayName: displayName),
      error: (error, _) => FileViewerGone(
        path: pane.path,
        displayName: displayName,
      ),
    );
    // Read once, at mount: the memory is a handoff across a resize, not a
    // binding. Watching it would make every scroll frame a rebuild.
    final memory = ref.read(filePaneViewMemoryProvider);
    final source = RosterSource.of(
      ref.watch(activeBrokerProfileProvider),
    )?.storageKey;
    final memoryKey = '$source\u0000${pane.key}';
    return SessionQuoteScope(
      onQuote: (text) =>
          ref.read(sessionQuoteTargetsProvider)[pane.session]?.call(text),
      child: FileViewerPane(
        key: ValueKey((memoryKey, memory.openGeneration(memoryKey))),
        content: content,
        documentStorage: ref
            .watch(htmlDocumentStorageStoreProvider)
            .forDocument(scope: source, document: pane.key),
        onOpenWith: kIsWeb
            ? null
            : () => openWorkspaceFileWithApp(
                context,
                ref,
                pane.session,
                pane.path,
              ),
        onDownload: switch (content) {
          FileViewerSource(preview: SessionFilePreview(:final size)) ||
          FileViewerUnsupported(:final size) => () => downloadWorkspaceFile(
            context,
            ref,
            pane.session,
            path: pane.path,
            // A media tab opens before its size is known; 0 is not "empty".
            size: size > 0 ? size : null,
          ),
          _ => null,
        },
        initialView:
            memory.read(memoryKey) ??
            (switch (ref
                .watch(filePanesControllerProvider)
                .valueOrNull
                ?.modes[pane.key]) {
              'source' => (mode: FileViewMode.source, offset: 0.0),
              'rendered' => (mode: FileViewMode.rendered, offset: 0.0),
              _ => null,
            }),
        offsetForMode: (mode) => memory.offset(memoryKey, mode),
        onAnchorHandled: anchor == null
            ? null
            : () {
                if (RosterSource.of(
                      ref.read(activeBrokerProfileProvider),
                    )?.storageKey !=
                    source) {
                  return;
                }
                final anchors = ref.read(filePaneAnchorProvider.notifier);
                if (anchors.state[pane.key] == anchor) {
                  anchors.update((value) => {...value}..remove(pane.key));
                }
              },
        onModeChanged: (mode) => ref
            .read(filePanesControllerProvider.notifier)
            .setMode(pane, mode.name)
            .ignore(),
        onViewChanged: (view) => memory.write(memoryKey, view),
        onOpenExternally: switch (content) {
          FileViewerSource(:final preview) => () => openWorkspaceHtmlInBrowser(
            sessionKey: '${pane.session.tool}/${pane.session.sessionId}',
            path: pane.path,
            html: preview.text,
            size: preview.size,
            truncated: preview.truncated,
          ),
          _ => null,
        },
        sessionLabel: sessionLabel,
        toolColor: tokens.toolColor(pane.session.tool),
        onRetry: () => ref.invalidate(filePaneReadProvider(pane)),
        onClose: () {
          // Closing a file forgets where you were in it: reopening it later is
          // a new read, not a resumed one.
          memory.forget(memoryKey);
          closeWorkspacePane(context, ref, pane).ignore();
        },
      ),
    );
  }
}
