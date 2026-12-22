import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Files staged in one session's composer.
///
/// `clientMessageId` names the prompt already carrying them while its receipt
/// is outstanding. Whoever takes the files back must settle that prompt rather
/// than offer them as unsent.
typedef StagedAttachmentDraft = ({
  List<SessionStagedAttachment> attachments,
  String? clientMessageId,
});

/// App-scope holder of [SessionStagedAttachmentDrafts].
final sessionStagedAttachmentDraftsProvider =
    Provider<SessionStagedAttachmentDrafts>(
      (ref) => SessionStagedAttachmentDrafts(),
    );

/// Keeps staged files while their session is closed.
///
/// A session's controller goes away with its tab or its server, and the draft
/// text is restored from storage. The files belong to the same draft, so they
/// wait here. Memory only: inline bytes and picker sources never reach disk, so
/// a restarted app starts without them.
final class SessionStagedAttachmentDrafts {
  final _drafts = <(String, SessionDetailKey), StagedAttachmentDraft>{};

  /// The files waiting for [key] on the broker [scope] names.
  StagedAttachmentDraft? read(String scope, SessionDetailKey key) =>
      _drafts[(scope, key)];

  /// Replaces what waits for [key]. No files leaves nothing behind.
  void save(String scope, SessionDetailKey key, StagedAttachmentDraft draft) {
    if (draft.attachments.isEmpty) {
      _drafts.remove((scope, key));
    } else {
      _drafts[(scope, key)] = draft;
    }
  }

  /// Drops every file held for a deleted server, at any address it had.
  void forgetProfile(String profileId) => _drafts.removeWhere(
    (key, _) => RosterSource.storageKeyBelongsToProfile(key.$1, profileId),
  );
}
