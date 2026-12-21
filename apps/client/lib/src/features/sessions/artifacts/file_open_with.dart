import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_artifact_descriptor.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_artifact_file_service.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_artifact_transfer_worker.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:cosyncing_client/src/features/transfers/data/local_transfer_file_opener.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Reuses the chunked disk cache and preserves the filename for OS handlers.
Future<bool> openWorkspaceFileWithApp(
  BuildContext context,
  WidgetRef ref,
  SessionDetailKey session,
  String path,
) async {
  final service = ref.read(sessionArtifactFileServiceProvider);
  final opener = ref.read(localTransferFileOpenerProvider);
  final file = await service.cacheSessionFile(
    tool: session.tool,
    sessionId: session.sessionId,
    path: path,
    fileName: path.split('/').last,
  );
  if (!context.mounted) return false;
  return (await opener.openFile(file.cachedFilePath)).isSuccess;
}

/// Opens delivered files through the native file handler.
Future<bool> openArtifactWithApp(
  BuildContext context,
  WidgetRef ref,
  SessionArtifactDescriptor artifact,
) async {
  final service = ref.read(sessionArtifactFileServiceProvider);
  final opener = ref.read(localTransferFileOpenerProvider);
  final file = await service.cacheArtifact(artifact);
  if (!context.mounted) return false;
  return (await opener.openFile(file.cachedFilePath)).isSuccess;
}

/// Downloads one workspace file through the transfer worker.
///
/// The one path behind both the Files list's per-entry Download and the file
/// viewer's header Download, so the platform's save behaviour — a browser
/// download on web, the background engine or Save as on Android, an export
/// on desktop — and the outcome copy cannot drift between the two. Only what
/// a foreground caller must be told is shown: a failure, a background start,
/// or the worker's own note about a copy it kept.
Future<void> downloadWorkspaceFile(
  BuildContext context,
  WidgetRef ref,
  SessionDetailKey session, {
  required String path,
  String? fileName,
  int? size,
}) async {
  final result = await ref
      .read(sessionArtifactTransferWorkerProvider)
      .downloadSessionFile(
        sessionKey: session,
        path: path,
        fileName: fileName ?? path.split('/').last,
        byteLength: size,
        hasActiveBrokerClient: ref
            .read(brokerClientProvider)
            .maybeWhen(data: (client) => client != null, orElse: () => false),
      );
  if (!context.mounted) return;
  final l10n = AppLocalizations.of(context);
  final message = switch (result.outcome) {
    SessionArtifactTransferWorkerOutcome.enqueuedInBackground =>
      l10n.sessionFileDownloadStartedInBackground,
    SessionArtifactTransferWorkerOutcome.cached => result.message,
    _ when !result.succeeded => l10n.sessionFileDownloadFailed,
    _ => null,
  };
  if (message == null) return;
  ScaffoldMessenger.maybeOf(
    context,
  )?.showSnackBar(SnackBar(content: Text(message)));
}
