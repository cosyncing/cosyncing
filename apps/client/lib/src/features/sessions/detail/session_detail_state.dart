import 'dart:collection';
import 'dart:convert';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/errors/user_facing_error.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_artifact_descriptor.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_artifact_file_service.dart';
import 'package:cosyncing_client/src/features/sessions/attachments/session_attachment_picker.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_bootstrap_state.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_connection.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_live_state.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_question_state.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_telemetry.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/requests/session_request_action_helpers.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/session_artifact_placement.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/session_conversation_turns.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/session_transcript_display.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/tool_display_mode.dart';
import 'package:flutter/foundation.dart';

part 'session_detail_history_navigation.dart';
part 'session_detail_history_window.dart';

/// How a controller-decided draft value should reach the composer (DR1).
enum SessionDraftSurfaceKind {
  /// Replace the composer content (multi-client sync / hydration), subject to
  /// the page's recent-typing guard.
  replace,

  /// Restore a failed send's text only while the composer is still empty.
  restoreIfEmpty,

  /// Replace the composer content unconditionally.
  ///
  /// Reserved for EXPLICIT user resolutions (a conflict banner choice). The
  /// recent-typing guard exists to stop remote content from stealing a
  /// composer the user is typing in — but a resolution IS the user acting,
  /// and rejecting it can be destructive: restoring a recovered failed prompt
  /// deletes its outbox row, so a surface that never applies would discard
  /// the only remaining copy.
  forceReplace,
}

/// Controller-decided composer content the page applies exactly once (DR1).
@immutable
final class SessionDraftSurface {
  /// Creates a surface directive.
  const SessionDraftSurface({
    required this.text,
    required this.token,
    required this.kind,
    this.supersedes,
  });

  /// Text the composer should hold.
  final String text;

  /// What the composer showed when this content was decided, for
  /// [SessionDraftSurfaceKind.replace].
  ///
  /// The page applies a surface a frame or more later. A composer that shows
  /// anything else by then holds words this decision never saw, and keeps
  /// them.
  final String? supersedes;

  /// Monotone application token; the page applies each token at most once and
  /// never replays a stale one.
  final int token;

  /// Replacement policy for non-empty local content.
  final SessionDraftSurfaceKind kind;
}

/// What produced a preserved two-version draft state (DR1).
enum SessionDraftConflictKind {
  /// This device's draft and the shared broker draft changed independently
  /// while apart. Resolution republishes or adopts the shared revision.
  sharedDivergence,

  /// A prompt whose send failed terminally, preserved beside newer composer
  /// text that arrived after it. Resolution is purely local — the recovered
  /// prompt has no broker revision to arbitrate against.
  unsentPrompt,
}

/// Preserved two-version draft state awaiting user resolution (DR1).
///
/// Both versions are durable on the local draft row; nothing is chosen by
/// wall-clock time or text similarity.
@immutable
final class SessionDraftConflict {
  /// Creates a conflict descriptor.
  const SessionDraftConflict({
    required this.localText,
    required this.sharedText,
    this.sharedRevision,
    this.kind = SessionDraftConflictKind.sharedDivergence,
    this.recoveredPromptId,
  });

  /// This device's unsynchronized draft text.
  final String localText;

  /// The preserved other version: the newer shared draft published while this
  /// device was away, or the text of a terminally failed send.
  final String sharedText;

  /// Broker revision of [sharedText], or null for a
  /// [SessionDraftConflictKind.unsentPrompt] (a failed local send never had
  /// one).
  final int? sharedRevision;

  /// Why both versions are being preserved.
  final SessionDraftConflictKind kind;

  /// Outbox client message id backing [sharedText], when this offer recovers
  /// a terminally failed prompt straight from its outbox row — the case where
  /// the durable draft row cannot hold the text (over the size cap).
  ///
  /// Travels with the banner so resolving it can remove the outbox row
  /// (retention: resolved failed rows are deleted) and so no controller state
  /// can outlive the offer it belongs to.
  final String? recoveredPromptId;
}

/// Stable identity for one session detail controller.
@immutable
class SessionDetailKey {
  /// Creates a [SessionDetailKey].
  const SessionDetailKey({
    required this.tool,
    required this.sessionId,
  });

  /// Broker tool id.
  final String tool;

  /// Session id within [tool].
  final String sessionId;

  @override
  bool operator ==(Object other) {
    return identical(this, other) ||
        other is SessionDetailKey &&
            other.tool == tool &&
            other.sessionId == sessionId;
  }

  @override
  int get hashCode => Object.hash(tool, sessionId);
}

/// One live-only OpenCode retry observation for the current attach.
@immutable
final class SessionTransientRetryStatus {
  /// Creates an attach-qualified retry observation.
  const SessionTransientRetryStatus({
    required this.providerDetail,
    required this.source,
    required this.sessionId,
    required this.attachGeneration,
    required this.eventSequence,
  });

  /// Bounded opaque provider prose from the adapter.
  final String providerDetail;

  /// Exact broker profile and endpoint that emitted the retry.
  final RosterSource source;

  /// Exact native session within [source].
  final String sessionId;

  /// Controller attach generation that admitted the event.
  final int attachGeneration;

  /// Monotone live-event order within the controller.
  final int eventSequence;
}

/// Stable presentation keys for attachment failures translated by the view.
const sessionAttachmentUnsupportedErrorKey =
    'session-attachment-error:unsupported';

/// File-picker failure presentation key.
const sessionAttachmentSelectionErrorKey = 'session-attachment-error:selection';

/// Paste/drop materialization failure presentation key.
const sessionAttachmentIntakeErrorKey = 'session-attachment-error:intake';

/// Single-file replacement failure presentation key.
const sessionAttachmentReplacementErrorKey =
    'session-attachment-error:replacement';

/// Count or byte-limit failure presentation key.
const sessionAttachmentLimitErrorKey = 'session-attachment-error:limit';

/// Chunked staging failure presentation key.
const sessionAttachmentStagingErrorKey = 'session-attachment-error:staging';

/// Terminal prompt receipt failure presentation key.
const sessionAttachmentDeliveryErrorKey = 'session-attachment-error:delivery';

/// Immutable state for the session detail lifecycle shell.
@immutable
final class SessionStagedAttachment {
  /// Creates one composer-owned attachment.
  const SessionStagedAttachment({
    required this.localId,
    required this.attachment,
    this.phase = SessionAttachmentUploadPhase.selected,
    this.message,
    this.uploadId,
    this.stagedRef,
    this.expiresAt,
  });

  /// Client-local identity used by remove/replace and outbox replay.
  final String localId;

  /// Live-only inline bytes or a re-openable staged source plus picker
  /// metadata.
  ///
  /// Neither source capabilities nor inline base64 are written to the outbox.
  final SessionAttachment attachment;

  /// Current staging/delivery phase.
  final SessionAttachmentUploadPhase phase;

  /// Localized presentation detail supplied by the view.
  final String? message;

  /// Chunked-upload id retained for explicit discard.
  final String? uploadId;

  /// Opaque broker-issued prompt reference for a large file.
  final String? stagedRef;

  /// Epoch milliseconds when [stagedRef] expires.
  final int? expiresAt;

  /// Whether this file rides inline on the bounded prompt frame.
  bool get isInline => attachment.isInline;

  /// Produces the exact prompt wire entry.
  PromptFileAttachment toPromptFile() {
    final reference = stagedRef;
    if (isInline) {
      return PromptFileAttachment.inline(
        name: attachment.name,
        mimeType: attachment.mimeType ?? 'application/octet-stream',
        size: attachment.byteLength,
        data: attachment.data!,
      );
    }
    if (reference == null || reference.isEmpty) {
      throw StateError('Large attachment has not finished staging.');
    }
    return PromptFileAttachment.staged(
      name: attachment.name,
      mimeType: attachment.mimeType ?? 'application/octet-stream',
      size: attachment.byteLength,
      stagedRef: reference,
    );
  }

  /// Metadata safe for durable outbox persistence (no bytes or paths).
  Map<String, dynamic> toOutboxJson() => {
    'localId': localId,
    'name': attachment.name,
    'mimeType': attachment.mimeType ?? 'application/octet-stream',
    'size': attachment.byteLength,
    if (uploadId != null) 'uploadId': uploadId,
    if (stagedRef != null) 'stagedRef': stagedRef,
    if (expiresAt != null) 'expiresAt': expiresAt,
  };

  /// Returns a copy with lifecycle overrides.
  SessionStagedAttachment copyWith({
    SessionAttachment? attachment,
    SessionAttachmentUploadPhase? phase,
    String? message,
    String? uploadId,
    String? stagedRef,
    int? expiresAt,
    bool clearMessage = false,
    bool clearUpload = false,
  }) {
    return SessionStagedAttachment(
      localId: localId,
      attachment: attachment ?? this.attachment,
      phase: phase ?? this.phase,
      message: clearMessage ? null : message ?? this.message,
      uploadId: clearUpload ? null : uploadId ?? this.uploadId,
      stagedRef: clearUpload ? null : stagedRef ?? this.stagedRef,
      expiresAt: clearUpload ? null : expiresAt ?? this.expiresAt,
    );
  }
}

/// Immutable controller state for one Session Detail surface.
class SessionDetailState {
  /// Creates a [SessionDetailState].
  const SessionDetailState({
    required this.tool,
    required this.sessionId,
    this.source,
    this.connectionStatus = SessionDetailConnectionStatus.disconnected,
    this.bootstrapState = const SessionDetailBootstrapState(),
    this.events = const [],
    this.transcriptWindow = const TranscriptHistoryWindow.uninitialized(),
    this.sessionInfo,
    this.connectionAuthority,
    this.joinExisting,
    this.restoreDrive,
    this.agentActions,
    this.error,
    this.renameSessionActionState = const SessionActionState.idle(),
    this.forkSessionActionState = const SessionActionState.idle(),
    this.cloneSessionActionState = const SessionActionState.idle(),
    this.artifactActionStates = const {},
    this.transcriptExportActionState = const TranscriptExportActionState.idle(),
    this.stagedAttachments = const [],
    this.optimisticPrompts = const [],
    this.transcriptClientKeys = const {},
    this.interruptPhase = SessionInterruptPhase.idle,
    this.commandProgress,
    this.historyPageLoading = false,
    this.historyPageError,
    this.historyPageErrorCode,
    this.historyRefusedCursors = const {},
    this.historyStartReached = false,
    this.transcriptResetGeneration = 0,
    this.driveRestorePhase = SessionDriveRestorePhase.idle,
    this.driveRestoreConflict,
    this.draftSurface,
    this.draftConflict,
    this.transientRetryStatus,
    this.detachedByUser = false,
  });

  /// Broker tool id.
  final String tool;

  /// Session id within [tool].
  final String sessionId;

  /// Broker this state's authoritative content belongs to.
  ///
  /// Stamped when the bootstrap resolves a profile, so everything the broker
  /// then reports — [sessionInfo] above all — carries provenance. Null before
  /// the first attach resolves a profile, and in direct state fixtures.
  ///
  /// A broker's identity is (profile, endpoint), never the profile id alone: a
  /// profile is an editable pointer, so re-pointing one at another machine
  /// keeps its id while changing which broker answers. Session ids are native
  /// to their broker, so two brokers can hold the same `tool`/`sessionId` pair
  /// and mean different sessions. Without the endpoint, the id compared equal
  /// across that edit and the retired broker's content stayed on screen.
  ///
  /// Clearing is asynchronous, so this is what every consumer qualifies
  /// against rather than trusting the controller to have cleared it already
  /// (see [forActiveSource]).
  final RosterSource? source;

  /// Current attach status.
  final SessionDetailConnectionStatus connectionStatus;

  /// Initial transcript bootstrap lifecycle state.
  final SessionDetailBootstrapState bootstrapState;

  /// Bounded control events and summary-only transcript events for Debug.
  ///
  /// Transcript bodies live only in [transcriptWindow]; keeping them out of
  /// this immutable log avoids a second unbounded decoded-history owner.
  final List<WireEvent> events;

  /// Explicit bounded transcript pages and reloadable gaps.
  ///
  /// Controller-owned states initialize this on the first history/message
  /// frame. The uninitialized sentinel keeps direct legacy state fixtures that
  /// provide only [events] working without putting event-log reduction back on
  /// the live controller path.
  final TranscriptHistoryWindow transcriptWindow;

  /// Most recent session info frame, if received.
  final SessionInfo? sessionInfo;

  /// Broker-derived authority of this Session Detail socket.
  final SessionConnectionAuthority? connectionAuthority;

  /// Revision-conditional existing-Drive action offered to this socket.
  final SessionJoinExistingAction? joinExisting;

  /// Broker offer to reopen Drive for an app-created session nobody drives.
  ///
  /// Held like [joinExisting] so a resident background attach that received
  /// it can act on it when the page is promoted to the foreground.
  final SessionRestoreDriveAction? restoreDrive;

  /// Capability-gated REST actions available for this session's agent.
  final SessionAgentActions? agentActions;

  /// Last controller-level error, if any.
  final LocalizedFailure? error;

  /// Current native session rename action state.
  final SessionActionState renameSessionActionState;

  /// Current fork session action state.
  final SessionActionState forkSessionActionState;

  /// Current clone session action state.
  final SessionActionState cloneSessionActionState;

  /// Per-artifact UI action states.
  ///
  /// Keys come from `SessionArtifactDescriptor.actionStateKey`.
  final Map<String, SessionArtifactActionState> artifactActionStates;

  /// Current transcript-export command state.
  final TranscriptExportActionState transcriptExportActionState;

  /// Ordered, bounded composer attachment staging state.
  final List<SessionStagedAttachment> stagedAttachments;

  /// Locally accepted prompts awaiting a canonical broker user-message echo.
  final List<SessionOptimisticPrompt> optimisticPrompts;

  /// Display-identity map for legacy (unstamped) echoes: canonical echo stable
  /// key → the app send's `clientMessageId` it delivered.
  ///
  /// A stamped echo carries `clientKey` in its own raw payload; a legacy no-id
  /// echo gets it only from the state-layer reconcile. Recording that
  /// association here lets the projection keep decorating the canonical row
  /// after its position holder retires, so the bubble's display identity never
  /// changes. Insertion-ordered and bounded by
  /// [kMaxRetainedTranscriptClientKeys].
  final Map<String, String> transcriptClientKeys;

  /// Lifecycle of the non-replayable interrupt action for the current turn.
  final SessionInterruptPhase interruptPhase;

  /// Current long-running slash-command feedback, if any.
  final SessionCommandProgress? commandProgress;

  /// Whether an older transcript page is currently in flight.
  final bool historyPageLoading;

  /// Typed paging failure for the current cursor chain.
  final LocalizedFailure? historyPageError;

  /// Machine-readable paging failure. Resource/source failures are terminal
  /// for this cursor epoch; transport/malformed failures remain retryable.
  final String? historyPageErrorCode;

  /// History positions the broker refused this attach, by the refusal's code
  /// (see [isHistoryCursorRefusalCode]). Only a range with one of them as an
  /// edge stops paging; every other range pages as usual. Cleared by the next
  /// history frame that answers no refresh, which replaces the positions.
  final Map<String, String> historyRefusedCursors;

  /// Whether a page request from [cursor] (toward [until], for a newer page)
  /// cannot succeed on this attach: paging was refused outright, or the
  /// broker refused one of those positions.
  bool historyPagingBlockedAt(String? cursor, {String? until}) =>
      isTerminalHistoryPageErrorCode(historyPageErrorCode) ||
      historyRefusedCursors.containsKey(cursor) ||
      historyRefusedCursors.containsKey(until);

  /// Whether the broker refused a position [gap] is an edge of: it loads from
  /// neither edge on this attach.
  bool historyGapRefused(TranscriptHistoryGapSegment gap) =>
      historyRefusedCursors.containsKey(gap.reloadCursor) ||
      historyRefusedCursors.containsKey(gap.forwardCursor);

  /// The refusal of the leading edge's position, when the broker refused it.
  String? get olderHistoryRefusal => historyRefusedCursors[olderHistoryCursor];

  /// Whether an authoritative history response reached the native beginning.
  final bool historyStartReached;

  /// Local generation of authoritative transcript replacements (U5).
  ///
  /// Advances by exactly one each time the controller accepts a
  /// `HistoryWireEvent(reset: true)` — the initial attach replay, a cached
  /// snapshot hydration, and any reconnect replay whose cursor was invalid,
  /// gone, diverged, or capped. It is a local counter, not derived from the
  /// summary-only debug log. Incremental history frames, live messages, older
  /// pages, notices, and tool projections never advance it. The transcript
  /// reveal gate re-arms only on this boundary.
  final int transcriptResetGeneration;

  /// Bounded lifecycle of an automatic Drive restoration attempt.
  ///
  /// `restoring` covers only the arbitration window between a reason-tagged
  /// resume attach and the broker's answer (a Driving session frame, an
  /// `attach-conflict`, or a connection change). Prompting stays gated on the
  /// broker's own control frame, never on this display state.
  final SessionDriveRestorePhase driveRestorePhase;

  /// Structured broker conflict from the last denied Drive restoration, if
  /// any. Preserved provenance means the manual Take over path stays open.
  final SessionDriveRestoreConflict? driveRestoreConflict;

  /// Latest controller-decided composer content (DR1 durable drafts), if any.
  final SessionDraftSurface? draftSurface;

  /// Unresolved local-vs-shared draft conflict (DR1), if any.
  final SessionDraftConflict? draftConflict;

  /// Current live OpenCode retry, never reconstructed from replayed history.
  final SessionTransientRetryStatus? transientRetryStatus;

  /// Whether the stream is closed because the user pressed Detach.
  ///
  /// A deliberate Detach never reopens on its own, so it must not read as a
  /// reconnect. Set only by the explicit Detach action and cleared by the next
  /// attach of any kind; every other path that closes the stream (a failed
  /// bootstrap, a transport suspension, an unsupported Observe) leaves it
  /// false.
  final bool detachedByUser;

  /// Retry detail only while every admission qualifier still matches.
  ///
  /// This fail-closed read covers the short asynchronous window where a source
  /// or attach replacement has begun but its clearing mutation has not reached
  /// the widget tree yet.
  SessionTransientRetryStatus? get activeTransientRetryStatus {
    final retry = transientRetryStatus;
    if (tool != 'opencode' ||
        retry == null ||
        retry.source != source ||
        retry.sessionId != sessionId ||
        retry.attachGeneration != bootstrapState.attempt) {
      return null;
    }
    return retry;
  }

  /// Human-readable event summaries for the debug timeline.
  List<String> get eventSummaries => _projection.eventSummaries;

  /// Canonical message events available for renderer-driven rendering.
  ///
  /// Includes both live `MessageWireEvent` frames and replayed history
  /// messages from `HistoryWireEvent`.
  List<AgentMessage> get messageEvents => _activeTranscript.canonicalMessages;

  /// Gap metadata from the latest history epoch, if the broker had to send a
  /// full replay instead of the requested delta.
  HistoryGap? get latestHistoryGap => _activeTranscript.latestHistoryGap;

  /// Tail-window metadata from the latest history epoch, if it was capped.
  HistoryTruncation? get latestHistoryTruncation =>
      _activeTranscript.latestHistoryTruncation;

  /// Cursor for the next older page.
  String? get olderHistoryCursor => _activeTranscript.olderHistoryCursor;

  /// Latest reconnect cursor represented by the durable transcript snapshot.
  String? get historyCursor => _activeTranscript.historyCursor;

  /// Whether another retained older page can be requested.
  ///
  /// A failed page request does not consume its cursor. Keeping this true lets
  /// the UI offer an explicit retry and prevents unrelated transcript commits
  /// from persisting a false end-of-history marker.
  bool get hasEarlierHistory => _activeTranscript.hasEarlierHistory;

  /// Current keyed goal/task state for the pinned Session Detail surface.
  SessionLiveState get liveState =>
      _activeTranscript.liveState ?? SessionLiveState.fromMessages(const []);

  /// Latest cost and context reading, coalesced out of the transcript.
  ///
  /// A context reading that reports tokens in use without a window of its own
  /// is measured against the current model's advertised
  /// [ModelOption.contextWindow]; without one it stays meterless.
  SessionTelemetry get telemetry => _activeTranscript.telemetry
      .withModelContextWindow(_currentModelContextWindow);

  int? get _currentModelContextWindow {
    final current = sessionInfo?.currentModel;
    if (current == null) return null;
    for (final option in models) {
      if (option.providerID == current.providerID &&
          option.modelID == current.modelID &&
          (option.variant ?? '') == (current.variant ?? '')) {
        return option.contextWindow;
      }
    }
    return null;
  }

  /// Durable transcript messages after state-only goal/task frames are routed
  /// to [liveState].
  List<AgentMessage> get transcriptMessageEvents =>
      _activeTranscript.transcriptMessagesWith(
        optimisticPrompts,
        transcriptClientKeys,
      );

  /// Contiguous transcript runs for rendering. Adjacent entries are separated
  /// by [transcriptHistoryGaps], so turn grouping never crosses an evicted
  /// middle range.
  List<List<AgentMessage>> get transcriptMessageSegments =>
      _activeTranscript.transcriptMessageSegmentsWith(
        optimisticPrompts,
        transcriptClientKeys,
      );

  /// Cached contiguous-run descriptors consumed by the transcript widget.
  ///
  /// Unchanged older pages retain their cached run and turn identities across
  /// a live tail update, so rendering work stays bounded to the recent page
  /// plus its single logical-turn boundary.
  List<TranscriptConversationSegment> transcriptConversationSegments(
    ToolDisplayMode mode, {
    TranscriptHistoryWorkCounter? work,
  }) => _activeTranscript.transcriptConversationSegmentsWith(
    optimisticPrompts,
    transcriptClientKeys,
    mode: mode,
    work: work,
  );

  /// Whether any retained page contains a renderable transcript row.
  bool get hasTranscriptMessages => _activeTranscript.hasTranscriptMessages;

  /// Latest canonical request resolution by request id.
  ///
  /// This folds page-local maps and never walks all transcript messages during
  /// a live rebuild.
  Map<String, String?> get resolvedRequestDecisions =>
      _activeTranscript.resolvedRequestDecisions;

  /// Cards no longer waiting for an answer although no resolution for them
  /// arrived (see [TranscriptHistoryWindow.withdrawnRequestIds]).
  Set<String> get withdrawnRequestIds => _activeTranscript.withdrawnRequestIds;

  /// Whose answer closed each settled request, by request id.
  ///
  /// Folded with the decisions and for the same reason: on a mod-synced row the
  /// terminal is a seat the user can answer from, and "Resolved in another
  /// client"
  /// is not the truth about their own keyboard.
  Map<String, ResolvedRequestAttribution> get resolvedRequestAttributions =>
      _activeTranscript.resolvedRequestAttributions;

  /// The answer each settled question closed with, by request id, where the
  /// broker said (see [TranscriptHistoryWindow.resolvedQuestionAnswers]).
  Map<String, List<List<String>>> get resolvedQuestionAnswers =>
      _activeTranscript.resolvedQuestionAnswers;

  /// Explicit gap rows between [transcriptMessageSegments].
  List<TranscriptHistoryGapSegment> get transcriptHistoryGaps =>
      _activeTranscript.gaps;

  /// Omitted range before the first retained segment, when an oversized local
  /// snapshot had no opaque boundary for the rows it dropped.
  TranscriptHistoryGapSegment? get leadingTranscriptHistoryGap =>
      _activeTranscript.leadingGap;

  /// Canonical transcript rows only — no optimistic rows, no decoration.
  ///
  /// This is the list optimistic slots index into; holder retirement measures
  /// echo/anchor adjacency against it.
  List<AgentMessage> get canonicalTranscriptMessages =>
      _activeTranscript.transcriptMessages;

  /// Insertion boundary a prompt accepted right now would pin itself after:
  /// the last content row, including a row without a broker key.
  ///
  /// Canonical only — pending optimistic rows are not anchors; concurrent
  /// pending prompts share a boundary and keep send order.
  String? get transcriptAnchorKey =>
      latestTranscriptAnchorKey(_activeTranscript.transcriptMessages);

  /// Run whose terminal event can establish the end of preceding work.
  String? get runningTranscriptKey {
    for (final row in canonicalTranscriptMessages.reversed) {
      if (row.type == AgentMessageType.runSummary) {
        return row.raw['status'] == 'running'
            ? stableTranscriptMessageKey(row)
            : null;
      }
    }
    return null;
  }

  /// Terminal output messages from live and replayed history frames.
  List<AgentMessage> get terminalOutputMessages =>
      _activeTranscript.terminalOutputMessages;

  /// File artifact messages from live and replayed history frames.
  List<AgentMessage> get fileArtifactMessages =>
      _activeTranscript.fileArtifactMessages;

  /// File artifact descriptors for UI affordance calculation.
  List<SessionArtifactDescriptor> get fileArtifactDescriptors =>
      _activeTranscript.fileArtifactDescriptors;

  /// Latest slash commands from the most recent `CommandsWireEvent`.
  List<SlashCommand> get commands => _projection.commands;

  /// Advertised action that can interrupt the current agent turn.
  ///
  /// Prefer `stop` when both spellings are present, while preserving the
  /// broker's exact command name for invocation.
  SlashCommand? get interruptCommand {
    SlashCommand? abort;
    for (final command in commands) {
      if (command.kind != SlashCommandKind.action) continue;
      final name = command.name.startsWith('/')
          ? command.name.substring(1)
          : command.name;
      switch (name.toLowerCase()) {
        case 'stop':
          return command;
        case 'abort':
          abort ??= command;
      }
    }
    return abort;
  }

  /// Latest model catalog from the most recent `OptionsWireEvent`.
  List<ModelOption> get models => _projection.models;

  /// Latest agent/mode catalog (e.g. build/plan) from the most recent
  /// `OptionsWireEvent`. Empty when the adapter advertises none — the mode
  /// control renders nothing then.
  List<AgentOption> get agents => _projection.agents;

  /// Latest permission-mode catalog from the most recent `OptionsWireEvent`.
  List<ModeOption> get modes => _projection.modes;

  /// Broker/client identity negotiation from the first stream frame.
  HelloWireEvent? get hello => events.whereType<HelloWireEvent>().lastOrNull;

  /// Whether every mutating control must remain disabled.
  bool get compatibilityReadOnly => hello?.compatibility.readOnly ?? false;

  /// Whether this session was spawned by another agent session rather than by a
  /// person.
  ///
  /// Read off [SessionInfo.origin], the same protocol field the broker's fork
  /// gate uses, so the affordance and the refusal cannot drift and no tool name
  /// is ever named here. Only `subagent` counts: `exec`/`vscode` are automated
  /// or IDE launches with no owning parent.
  bool get isAgentOwnedSession => sessionInfo?.origin == SessionOrigin.subagent;

  /// Whether forking this session is refused as agent-owned right now.
  ///
  /// The single predicate every fork gate answers — the controller's own gate
  /// and both visible affordances. It folds the local lineage fact together
  /// with a STANDING refusal, because the broker's typed 409 exists precisely
  /// for the case where local lineage is missing, stale, or peer-served: there
  /// [isAgentOwnedSession] is false, so a gate reading only that would keep
  /// offering an action the controller has already refused, turning every tap
  /// into another refusal SnackBar.
  ///
  /// Not permanent: an authoritative session frame that no longer classifies
  /// the session as `subagent` clears the refusal (see the `SessionWireEvent`
  /// branch of the controller's event fold), and both affordances return.
  bool get forkBlockedAsAgentOwned =>
      isAgentOwnedSession ||
      forkSessionActionState.refusal == SessionActionRefusal.agentOwnedSession;

  /// Latest broker-relayed shared composer draft, if one was received.
  DraftWireEvent? get latestDraft => _projection.latestDraft;

  _SessionDetailProjection get _projection {
    final cached = _sessionDetailProjectionCache[events];
    if (cached != null) return cached;
    final projection = _SessionDetailProjection.fromEvents(events);
    _sessionDetailProjectionCache[events] = projection;
    return projection;
  }

  TranscriptHistoryWindow get _activeTranscript {
    if (transcriptWindow.initialized) return transcriptWindow;
    final cached = _legacyTranscriptWindowCache[events];
    if (cached != null) return cached;
    final window = TranscriptHistoryWindow.fromEvents(events);
    _legacyTranscriptWindowCache[events] = window;
    return window;
  }

  /// Explicit active page table, including the legacy-fixture adapter.
  TranscriptHistoryWindow get activeTranscriptWindow => _activeTranscript;

  /// This state as the active broker is entitled to see it.
  ///
  /// Returns `this` unless the stamped [source] contradicts [activeSource], in
  /// which case NOTHING broker-owned survives: the result is the neutral state
  /// this session starts from. Every payload here — the session frame,
  /// transcript, drafts, terminal output, commands and models, errors,
  /// optimistic prompts, action states — was reported by the other broker
  /// about its own session, and none of it may be displayed, applied to the
  /// composer, persisted, or keyed on. Dropping the session frame alone would
  /// leave the rest of that broker's content on screen.
  ///
  /// Qualification is by (profile, endpoint). Comparing profile ids alone let
  /// an endpoint edit keep its id and therefore keep the previous machine's
  /// content and control state on screen.
  ///
  /// This exists because retirement is not synchronous. Switching brokers
  /// queues an attach, and that attach awaits a connection reset — two stream
  /// cancellations and a socket close — before it replaces the state, so the
  /// old broker's content survives well past the frame that switched.
  ///
  /// An unstamped state (null [source]) predates any resolved profile and is
  /// passed through; it cannot carry a broker's content.
  SessionDetailState forActiveSource(RosterSource? activeSource) {
    final owner = source;
    if (owner == null || owner == activeSource) return this;
    return SessionDetailState(tool: tool, sessionId: sessionId);
  }

  /// Returns a copy with optional overrides.
  SessionDetailState copyWith({
    RosterSource? source,
    SessionDetailConnectionStatus? connectionStatus,
    SessionDetailBootstrapState? bootstrapState,
    List<WireEvent>? events,
    TranscriptHistoryWindow? transcriptWindow,
    SessionInfo? sessionInfo,
    SessionConnectionAuthority? connectionAuthority,
    SessionJoinExistingAction? joinExisting,
    SessionRestoreDriveAction? restoreDrive,
    SessionAgentActions? agentActions,
    LocalizedFailure? error,
    SessionActionState? renameSessionActionState,
    SessionActionState? forkSessionActionState,
    SessionActionState? cloneSessionActionState,
    Map<String, SessionArtifactActionState>? artifactActionStates,
    TranscriptExportActionState? transcriptExportActionState,
    List<SessionStagedAttachment>? stagedAttachments,
    List<SessionOptimisticPrompt>? optimisticPrompts,
    Map<String, String>? transcriptClientKeys,
    SessionInterruptPhase? interruptPhase,
    SessionCommandProgress? commandProgress,
    bool? historyPageLoading,
    LocalizedFailure? historyPageError,
    String? historyPageErrorCode,
    Map<String, String>? historyRefusedCursors,
    bool? historyStartReached,
    int? transcriptResetGeneration,
    SessionDriveRestorePhase? driveRestorePhase,
    SessionDriveRestoreConflict? driveRestoreConflict,
    SessionDraftSurface? draftSurface,
    SessionDraftConflict? draftConflict,
    SessionTransientRetryStatus? transientRetryStatus,
    bool? detachedByUser,
    bool clearError = false,
    bool clearSessionInfo = false,
    bool clearConnectionAuthority = false,
    bool clearJoinExisting = false,
    bool clearRestoreDrive = false,
    bool clearArtifactActionStates = false,
    bool clearStagedAttachments = false,
    bool clearOptimisticPrompts = false,
    bool clearCommandProgress = false,
    bool clearHistoryPageError = false,
    bool clearDriveRestoreConflict = false,
    bool clearDraftConflict = false,
    bool clearTransientRetryStatus = false,
  }) {
    return SessionDetailState(
      tool: tool,
      sessionId: sessionId,
      source: source ?? this.source,
      connectionStatus: connectionStatus ?? this.connectionStatus,
      bootstrapState: bootstrapState ?? this.bootstrapState,
      events: events == null ? this.events : List.unmodifiable(events),
      transcriptWindow: transcriptWindow ?? this.transcriptWindow,
      sessionInfo: clearSessionInfo ? null : sessionInfo ?? this.sessionInfo,
      connectionAuthority: clearSessionInfo || clearConnectionAuthority
          ? null
          : connectionAuthority ?? this.connectionAuthority,
      joinExisting: clearSessionInfo || clearJoinExisting
          ? null
          : joinExisting ?? this.joinExisting,
      restoreDrive: clearSessionInfo || clearRestoreDrive
          ? null
          : restoreDrive ?? this.restoreDrive,
      agentActions: agentActions ?? this.agentActions,
      error: clearError ? null : error ?? this.error,
      renameSessionActionState:
          renameSessionActionState ?? this.renameSessionActionState,
      forkSessionActionState:
          forkSessionActionState ?? this.forkSessionActionState,
      cloneSessionActionState:
          cloneSessionActionState ?? this.cloneSessionActionState,
      artifactActionStates: clearArtifactActionStates
          ? const {}
          : Map.unmodifiable(artifactActionStates ?? this.artifactActionStates),
      transcriptExportActionState:
          transcriptExportActionState ?? this.transcriptExportActionState,
      stagedAttachments: clearStagedAttachments
          ? const []
          : List.unmodifiable(stagedAttachments ?? this.stagedAttachments),
      optimisticPrompts: clearOptimisticPrompts
          ? const []
          : optimisticPrompts == null
          ? this.optimisticPrompts
          : List.unmodifiable(optimisticPrompts),
      transcriptClientKeys: transcriptClientKeys == null
          ? this.transcriptClientKeys
          : Map.unmodifiable(transcriptClientKeys),
      interruptPhase: interruptPhase ?? this.interruptPhase,
      commandProgress: clearCommandProgress
          ? null
          : commandProgress ?? this.commandProgress,
      historyPageLoading: historyPageLoading ?? this.historyPageLoading,
      historyPageError: clearHistoryPageError
          ? null
          : historyPageError ?? this.historyPageError,
      historyPageErrorCode: clearHistoryPageError
          ? null
          : historyPageErrorCode ?? this.historyPageErrorCode,
      historyRefusedCursors: historyRefusedCursors == null
          ? this.historyRefusedCursors
          : Map.unmodifiable(historyRefusedCursors),
      historyStartReached: historyStartReached ?? this.historyStartReached,
      transcriptResetGeneration:
          transcriptResetGeneration ?? this.transcriptResetGeneration,
      driveRestorePhase: driveRestorePhase ?? this.driveRestorePhase,
      driveRestoreConflict: clearDriveRestoreConflict
          ? null
          : driveRestoreConflict ?? this.driveRestoreConflict,
      draftSurface: draftSurface ?? this.draftSurface,
      draftConflict: clearDraftConflict
          ? null
          : draftConflict ?? this.draftConflict,
      transientRetryStatus: clearTransientRetryStatus
          ? null
          : transientRetryStatus ?? this.transientRetryStatus,
      detachedByUser: detachedByUser ?? this.detachedByUser,
    );
  }

  /// Returns action state for a specific descriptor.
  SessionArtifactActionState actionStateFor(String actionKey) {
    return artifactActionStates[actionKey] ??
        const SessionArtifactActionState(
          phase: SessionArtifactActionPhase.idle,
        );
  }
}

/// Lifecycle of an agent-turn interrupt request.
enum SessionInterruptPhase {
  /// No interrupt is in flight for the current turn.
  idle,

  /// The stop/abort command is being written to the live transport.
  sending,

  /// The transport accepted the command; wait for the run to leave working.
  requested,
}

/// Result of asking the live session to interrupt its current turn.
enum SessionInterruptOutcome {
  /// The advertised stop/abort command was sent.
  sent,

  /// This session did not advertise a stop/abort action.
  unsupported,

  /// The turn finished before interrupt dispatch was accepted.
  notWorking,

  /// The live connection or session ownership does not allow mutation.
  unavailable,

  /// This turn already has an interrupt in flight or accepted.
  alreadyRequested,

  /// The transport rejected or failed to send the command.
  failed,
}

/// Bounded lifecycle of an automatic Drive restoration attempt.
enum SessionDriveRestorePhase {
  /// No restoration is in flight.
  idle,

  /// A reason-tagged drive attach was sent; waiting for the broker's
  /// arbitration answer.
  restoring,

  /// The broker denied the restore with a structured `attach-conflict`; the
  /// socket continued as Observe and local provenance was preserved.
  conflict,
}

/// Structured result of a denied automatic Drive restoration.
class SessionDriveRestoreConflict {
  /// Creates a conflict record.
  const SessionDriveRestoreConflict({
    required this.reason,
    required this.code,
    required this.message,
  });

  /// The drive-attach reason the client sent.
  final String reason;

  /// Stable machine code from the broker (`DRIVE_OWNERSHIP_CONFLICT`,
  /// `DRIVE_OWNERSHIP_UNKNOWN`, `DRIVE_NATIVE_SESSION_UNRESUMABLE`, or
  /// `DRIVE_RESTORE_FAILED`), or the client-local `DRIVE_RESTORE_TIMEOUT` for
  /// a takeover the broker never confirmed.
  final String code;

  /// Human-readable broker/adapter detail.
  final String message;
}

final Expando<TranscriptHistoryWindow> _legacyTranscriptWindowCache =
    Expando<TranscriptHistoryWindow>('legacy transcript window');
final Expando<_TranscriptHistoryDerived> _transcriptHistoryDerivedCache =
    Expando<_TranscriptHistoryDerived>('transcript history derived');
final Expando<_TranscriptHistoryPresentation>
_transcriptHistoryPresentationCache = Expando<_TranscriptHistoryPresentation>(
  'transcript history presentation',
);
final Expando<_TranscriptHistoryPageDerived> _transcriptHistoryPageCache =
    Expando<_TranscriptHistoryPageDerived>('transcript history page derived');
final Expando<_TranscriptHistoryRunCache> _transcriptHistoryRunCache =
    Expando<_TranscriptHistoryRunCache>('transcript history run derived');
final Expando<_ConversationTurnsByMode> _conversationTurnsByMessages =
    Expando<_ConversationTurnsByMode>('conversation turns by page messages');

/// Whose answer closed a settled request, and why the broker let it go when
/// nobody did.
///
/// Folded from the request's `*-resolved` frame rather than the request card:
/// on a mod-synced session the card is drawn before anyone answers, and the
/// request row is the one that stays on screen. Both parts are optional
/// because an older broker says neither, and a resolution that named nobody
/// and gave no reason renders exactly as it did before this existed.
final class ResolvedRequestAttribution {
  /// Attribution for one settled request, with either part absent when the
  /// broker did not say it.
  const ResolvedRequestAttribution({this.decider, this.releaseReason});

  /// The seat that answered: the app, the terminal's own prompt, or nobody.
  final PermissionDecidedBy? decider;

  /// Why the broker released the call instead of answering it, where that was
  /// the resolution. Kept beside the decider because a deadline has both —
  /// nobody answered, and a reason the asking stopped.
  final PermissionReleaseReason? releaseReason;
}

/// Observes controller work that precedes the per-run rendering counters.
@visibleForTesting
TranscriptHistoryWorkCounter? debugTranscriptHistoryWork;

/// Test-only counter for proving live-message work is independent of loaded
/// history depth.
final class TranscriptHistoryWorkCounter {
  /// Full transcript merges across all retained pages, including cache misses.
  int windowMerges = 0;

  /// Full transcript position indexes built to retire prompt holders.
  int retirementScans = 0;

  /// Number of messages inspected while finding an identity.
  int inspectedMessages = 0;

  /// Number of decoded-size estimates performed.
  int estimatedMessages = 0;

  /// Messages scanned to build page-local and contiguous-run canonical state.
  int derivedMessages = 0;

  /// Canonical run messages scanned by optimistic/client-key projection.
  int projectedMessages = 0;

  /// Presented run messages scanned to build conversation turns.
  int conversationMessages = 0;

  /// Contiguous canonical run projections reused without rescanning messages.
  int reusedDerivedRuns = 0;

  /// Conversation-turn lists reused without rebuilding display entries.
  int reusedConversationSegments = 0;
}

_TranscriptHistoryPageDerived _pageDerived(
  TranscriptHistoryPage page, {
  TranscriptHistoryWorkCounter? work,
}) {
  final cached = _transcriptHistoryPageCache[page];
  if (cached != null) return cached;
  final derived = _TranscriptHistoryPageDerived.fromPage(page, work: work);
  _transcriptHistoryPageCache[page] = derived;
  return derived;
}

final class _TranscriptHistoryPageDerived {
  _TranscriptHistoryPageDerived({
    required this.canonicalMessages,
    required this.transcriptMessages,
    required this.resolvedRequestDecisions,
    required this.resolvedRequestAttributions,
    required this.resolvedQuestionAnswers,
    required this.terminalOutputMessages,
    required this.fileArtifactMessages,
    required this.fileArtifactDescriptors,
    required this.rowIndexByKey,
  });

  factory _TranscriptHistoryPageDerived.fromPage(
    TranscriptHistoryPage page, {
    TranscriptHistoryWorkCounter? work,
  }) {
    work?.derivedMessages += page.messages.length;
    final canonical = <AgentMessage>[];
    final indexByKey = <String, int>{};
    final rowIndexByKey = <String, int>{};
    for (var row = 0; row < page.messages.length; row++) {
      final message = page.messages[row];
      final key = stableTranscriptMessageKey(message);
      if (key != null) rowIndexByKey.putIfAbsent(key, () => row);
      final existingIndex = key == null ? null : indexByKey[key];
      if (existingIndex == null) {
        if (key != null) indexByKey[key] = canonical.length;
        canonical.add(message);
      } else {
        canonical[existingIndex] = mergeStableTranscriptMessage(
          canonical[existingIndex],
          message,
        );
      }
    }
    final transcript = List<AgentMessage>.unmodifiable(
      canonical.where(
        (message) =>
            !isSessionLiveStateMessage(message) &&
            !isSessionTelemetryMessage(message),
      ),
    );
    final resolutions = <String, String?>{};
    final attributions = <String, ResolvedRequestAttribution>{};
    final questionAnswers = <String, List<List<String>>>{};
    for (final message in canonical) {
      if (message.type != AgentMessageType.permissionResolved &&
          message.type != AgentMessageType.questionResolved) {
        continue;
      }
      final requestId = extractRequestIdFromMessage(message);
      if (requestId == null) continue;
      resolutions[requestId] = message.raw['decision'] is String
          ? message.raw['decision'] as String
          : null;
      final answers = message.questionResolvedAnswers;
      if (answers != null) questionAnswers[requestId] = answers;
      // Read from the typed accessors, not the raw map: an absent or
      // unrecognised
      // attribution is a thing the broker did not say, and only the decode can
      // tell
      // that apart from a value this client has not met.
      final decider =
          message.permissionDecidedBy ?? message.questionResolvedDecidedBy;
      final reason =
          message.permissionReleaseReason ??
          message.questionResolvedReleaseReason;
      if (decider == null && reason == null) continue;
      attributions[requestId] = ResolvedRequestAttribution(
        decider: decider,
        releaseReason: reason,
      );
    }
    return _TranscriptHistoryPageDerived(
      canonicalMessages: List<AgentMessage>.unmodifiable(canonical),
      transcriptMessages: transcript,
      resolvedRequestDecisions: Map<String, String?>.unmodifiable(resolutions),
      resolvedRequestAttributions:
          Map<String, ResolvedRequestAttribution>.unmodifiable(
            attributions,
          ),
      resolvedQuestionAnswers: Map<String, List<List<String>>>.unmodifiable(
        questionAnswers,
      ),
      terminalOutputMessages: List<AgentMessage>.unmodifiable(
        canonical.where(
          (message) => message.type == AgentMessageType.terminalOutput,
        ),
      ),
      fileArtifactMessages: List<AgentMessage>.unmodifiable(
        canonical.where(
          (message) => message.type == AgentMessageType.fileArtifact,
        ),
      ),
      fileArtifactDescriptors: List<SessionArtifactDescriptor>.unmodifiable(
        canonical
            .where(
              (message) => message.type == AgentMessageType.fileArtifact,
            )
            .map(SessionArtifactDescriptor.fromMessage)
            .whereType<SessionArtifactDescriptor>(),
      ),
      rowIndexByKey: Map<String, int>.unmodifiable(rowIndexByKey),
    );
  }

  final List<AgentMessage> canonicalMessages;
  final List<AgentMessage> transcriptMessages;
  final Map<String, String?> resolvedRequestDecisions;
  final Map<String, ResolvedRequestAttribution> resolvedRequestAttributions;
  final Map<String, List<List<String>>> resolvedQuestionAnswers;
  final List<AgentMessage> terminalOutputMessages;
  final List<AgentMessage> fileArtifactMessages;
  final List<SessionArtifactDescriptor> fileArtifactDescriptors;

  /// The first row of the page holding each stable key.
  final Map<String, int> rowIndexByKey;
}

_TranscriptHistoryRunDerived _runDerived(
  List<TranscriptHistoryPage> pages, {
  TranscriptHistoryWorkCounter? work,
}) {
  final owner = pages.first;
  final cache =
      _transcriptHistoryRunCache[owner] ?? _TranscriptHistoryRunCache();
  _transcriptHistoryRunCache[owner] = cache;
  final cached = cache.lookup(pages);
  if (cached != null) {
    work?.reusedDerivedRuns += 1;
    return cached;
  }
  final derived = _TranscriptHistoryRunDerived.fromPages(pages, work: work);
  cache.entry = derived;
  return derived;
}

/// Test-only count of derived run projections still reachable through [page]
/// as a run owner.
@visibleForTesting
int debugRetainedDerivedRunCount(TranscriptHistoryPage page) =>
    _transcriptHistoryRunCache[page]?.entry == null ? 0 : 1;

/// Test-only view of the pages a run cache keeps alive through [page].
///
/// This is the memory-contract surface: whatever these pages hold — messages,
/// canonical keys, presentation — stays resident, so the retained set must be
/// a subset of the active window rather than merely a bounded entry count.
@visibleForTesting
List<TranscriptHistoryPage> debugRetainedDerivedRunPages(
  TranscriptHistoryPage page,
) => _transcriptHistoryRunCache[page]?.entry?.pages ?? const [];

bool _samePageRun(
  List<TranscriptHistoryPage> left,
  List<TranscriptHistoryPage> right,
) {
  if (left.length != right.length) return false;
  for (var index = 0; index < left.length; index++) {
    if (!identical(left[index], right[index])) return false;
  }
  return true;
}

/// The one derived run projection retained per owner page.
///
/// A run projection pins every page it spans, so caching more than the CURRENT
/// run would keep pages the active window has already evicted — H1's
/// five-page/4 MiB contract would then bound the window but not memory. One
/// owner can be asked for several page combinations (reloading and evicting a
/// middle gap keeps a run's oldest page alive while the rest of the run
/// changes), and every superseded combination is exactly the case that must
/// NOT survive. Holding a single entry keeps retention a strict subset of the
/// active window; [_releaseNonOwnerRunCaches] covers the other direction, a
/// page that stops being an owner at all.
final class _TranscriptHistoryRunCache {
  /// The current run projection. Assigning a new one releases the superseded
  /// run, and with it every page only that run still referenced.
  _TranscriptHistoryRunDerived? entry;

  /// Returns the derived projection for [pages] when it is the current one.
  _TranscriptHistoryRunDerived? lookup(List<TranscriptHistoryPage> pages) {
    final cached = entry;
    if (cached == null || !_samePageRun(cached.pages, pages)) return null;
    return cached;
  }
}

/// Drops the run cache of every active page that no longer owns a run.
///
/// Eviction and gap reloads reshape runs, so a page that was an owner one
/// frame ago can become a mid-run member the next. Its cached projection would
/// still span the run it owned back then — including pages since evicted — and
/// the page is still reachable from the window, so nothing else would ever
/// release it.
void _releaseNonOwnerRunCaches(
  List<TranscriptHistoryPage> pages,
  List<List<TranscriptHistoryPage>> pageRuns,
) {
  final owners = <TranscriptHistoryPage>{
    for (final run in pageRuns) run.first,
  };
  for (final page in pages) {
    if (owners.contains(page)) continue;
    _transcriptHistoryRunCache[page] = null;
  }
}

final class _TranscriptHistoryRunDerived {
  _TranscriptHistoryRunDerived({
    required this.pages,
    required this.transcriptMessages,
    required this.stableKeys,
  });

  factory _TranscriptHistoryRunDerived.fromPages(
    List<TranscriptHistoryPage> pages, {
    TranscriptHistoryWorkCounter? work,
  }) {
    final canonical = <AgentMessage>[];
    final indexByKey = <String, int>{};
    for (final page in pages) {
      final pageMessages = _pageDerived(page, work: work).canonicalMessages;
      work?.derivedMessages += pageMessages.length;
      for (final message in pageMessages) {
        final key = stableTranscriptMessageKey(message);
        final existingIndex = key == null ? null : indexByKey[key];
        if (existingIndex == null) {
          if (key != null) indexByKey[key] = canonical.length;
          canonical.add(message);
        } else {
          canonical[existingIndex] = mergeStableTranscriptMessage(
            canonical[existingIndex],
            message,
          );
        }
      }
    }
    return _TranscriptHistoryRunDerived(
      pages: List<TranscriptHistoryPage>.unmodifiable(pages),
      transcriptMessages: List<AgentMessage>.unmodifiable(
        canonical.where(
          (message) =>
              !isSessionLiveStateMessage(message) &&
              !isSessionTelemetryMessage(message),
        ),
      ),
      stableKeys: Set<String>.unmodifiable(indexByKey.keys),
    );
  }

  final List<TranscriptHistoryPage> pages;
  final List<AgentMessage> transcriptMessages;
  final Set<String> stableKeys;
  late final positions = _PromptPositions(transcriptMessages);
  _TranscriptHistoryRunPresentation? _presentation;

  List<AgentMessage> present({
    required List<_PromptPlacement> placements,
    required Map<String, String> clientKeys,
    TranscriptHistoryWorkCounter? work,
  }) {
    final relevantClientKeys = <String, String>{
      for (final entry in clientKeys.entries)
        if (stableKeys.contains(entry.key)) entry.key: entry.value,
    };
    final cached = _presentation;
    if (cached != null &&
        listEquals(cached.placements, placements) &&
        mapEquals(cached.clientKeys, relevantClientKeys)) {
      return cached.messages;
    }
    work?.projectedMessages += transcriptMessages.length;
    final messages = _projectPrompts(
      transcriptMessages,
      placements,
      relevantClientKeys,
    );
    _presentation = _TranscriptHistoryRunPresentation(
      placements: List<_PromptPlacement>.unmodifiable(
        placements,
      ),
      clientKeys: Map<String, String>.unmodifiable(relevantClientKeys),
      messages: messages,
    );
    return messages;
  }
}

final class _TranscriptHistoryRunPresentation {
  const _TranscriptHistoryRunPresentation({
    required this.placements,
    required this.clientKeys,
    required this.messages,
  });

  final List<_PromptPlacement> placements;
  final Map<String, String> clientKeys;
  final List<AgentMessage> messages;
}

final class _ConversationTurnsByMode {
  final Map<ToolDisplayMode, List<ConversationTurn>> values = {};
}

List<ConversationTurn> _conversationTurnsForRun(
  List<AgentMessage> messages, {
  required ToolDisplayMode mode,
  TranscriptHistoryWorkCounter? work,
}) {
  final cache =
      _conversationTurnsByMessages[messages] ?? _ConversationTurnsByMode();
  _conversationTurnsByMessages[messages] = cache;
  final cached = cache.values[mode];
  if (cached != null) {
    work?.reusedConversationSegments += 1;
    return cached;
  }
  work?.conversationMessages += messages.length;
  final turns = buildConversationTurns(messages: messages, mode: mode);
  cache.values[mode] = turns;
  return turns;
}

({List<ConversationTurn> previous, List<ConversationTurn> current})
_stitchConversationBoundary(
  List<ConversationTurn> previous,
  List<ConversationTurn> current,
) {
  final left = previous.last;
  final right = current.first;
  final mergedModelText = left.modelText.isEmpty
      ? right.modelText
      : right.modelText.isEmpty
      ? left.modelText
      : '${left.modelText}\n\n${right.modelText}';
  final leftBoundary = left.content.isEmpty ? null : left.content.last;
  final rightBoundary = right.content.isEmpty ? null : right.content.first;
  final stitchedTool =
      leftBoundary is ToolTranscriptDisplayEntry &&
          rightBoundary is ToolTranscriptDisplayEntry &&
          leftBoundary.callId != null &&
          leftBoundary.callId == rightBoundary.callId
      ? ToolTranscriptDisplayEntry(
          call: leftBoundary.call ?? rightBoundary.call,
          result: rightBoundary.result ?? leftBoundary.result,
          sourceIndices: List<int>.unmodifiable([
            ...leftBoundary.sourceIndices,
            ...rightBoundary.sourceIndices,
          ]),
        )
      : null;
  final content = stitchedTool == null
      ? _CombinedImmutableList(left.content, right.content)
      : _StitchedToolContentList(
          left.content,
          stitchedTool,
          right.content,
        );
  final merged = ConversationTurn(
    index: left.index,
    turnKey: left.turnKey,
    openReason: left.openReason,
    userMessage: left.userMessage,
    continuationOpener: left.continuationOpener,
    content: content,
    modelText: mergedModelText,
    distinctToolCallCount:
        left.distinctToolCallCount +
        right.distinctToolCallCount -
        (stitchedTool == null ? 0 : 1),
    runSummary: right.runSummary ?? left.runSummary,
  );
  return (
    previous: _ReplaceLastImmutableList(previous, merged),
    current: _DropFirstImmutableList(current),
  );
}

final class _CombinedImmutableList<E> extends ListBase<E> {
  _CombinedImmutableList(this.left, this.right);

  final List<E> left;
  final List<E> right;

  @override
  int get length => left.length + right.length;

  @override
  set length(int value) => throw UnsupportedError('immutable list');

  @override
  E operator [](int index) =>
      index < left.length ? left[index] : right[index - left.length];

  @override
  void operator []=(int index, E value) =>
      throw UnsupportedError('immutable list');
}

final class _StitchedToolContentList
    extends ListBase<SessionTranscriptDisplayEntry> {
  _StitchedToolContentList(this.left, this.tool, this.right);

  final List<SessionTranscriptDisplayEntry> left;
  final ToolTranscriptDisplayEntry tool;
  final List<SessionTranscriptDisplayEntry> right;

  @override
  int get length => left.length + right.length - 1;

  @override
  set length(int value) => throw UnsupportedError('immutable list');

  @override
  SessionTranscriptDisplayEntry operator [](int index) {
    final leftPrefixLength = left.length - 1;
    if (index < leftPrefixLength) return left[index];
    if (index == leftPrefixLength) return tool;
    return right[index - left.length + 1];
  }

  @override
  void operator []=(int index, SessionTranscriptDisplayEntry value) =>
      throw UnsupportedError('immutable list');
}

final class _ReplaceLastImmutableList<E> extends ListBase<E> {
  _ReplaceLastImmutableList(this.source, this.replacement);

  final List<E> source;
  final E replacement;

  @override
  int get length => source.length;

  @override
  set length(int value) => throw UnsupportedError('immutable list');

  @override
  E operator [](int index) =>
      index == source.length - 1 ? replacement : source[index];

  @override
  void operator []=(int index, E value) =>
      throw UnsupportedError('immutable list');
}

final class _DropFirstImmutableList<E> extends ListBase<E> {
  _DropFirstImmutableList(this.source);

  final List<E> source;

  @override
  int get length => source.isEmpty ? 0 : source.length - 1;

  @override
  set length(int value) => throw UnsupportedError('immutable list');

  @override
  E operator [](int index) => source[index + 1];

  @override
  void operator []=(int index, E value) =>
      throw UnsupportedError('immutable list');
}

final class _TranscriptHistoryDerived {
  _TranscriptHistoryDerived({
    required this.canonicalMessages,
    required this.transcriptMessages,
    required this.gaps,
    required this.transcriptGroups,
  });

  factory _TranscriptHistoryDerived.fromWindow(
    TranscriptHistoryWindow window,
  ) {
    debugTranscriptHistoryWork?.windowMerges++;
    final pageGroups = <List<TranscriptHistoryPage>>[];
    final gaps = <TranscriptHistoryGapSegment>[];
    for (final page in window.pages) {
      if (pageGroups.isEmpty) {
        pageGroups.add([page]);
        continue;
      }
      final previous = pageGroups.last.last;
      final gap = _historyGapBetween(previous, page, window.releasedRanges);
      if (gap == null) {
        pageGroups.last.add(page);
      } else {
        gaps.add(gap);
        pageGroups.add([page]);
      }
    }

    final canonicalGroups = <List<AgentMessage>>[
      for (final _ in pageGroups) <AgentMessage>[],
    ];
    final locationByKey = <String, ({int group, int index})>{};
    for (var groupIndex = 0; groupIndex < pageGroups.length; groupIndex++) {
      for (final page in pageGroups[groupIndex]) {
        for (final message in _pageDerived(page).canonicalMessages) {
          final key = stableTranscriptMessageKey(message);
          final existing = key == null ? null : locationByKey[key];
          if (existing != null) {
            canonicalGroups[existing.group][existing.index] =
                mergeStableTranscriptMessage(
                  canonicalGroups[existing.group][existing.index],
                  message,
                );
            continue;
          }
          if (key != null) {
            locationByKey[key] = (
              group: groupIndex,
              index: canonicalGroups[groupIndex].length,
            );
          }
          canonicalGroups[groupIndex].add(message);
        }
      }
    }
    final transcriptGroups = <List<AgentMessage>>[
      for (final group in canonicalGroups)
        List<AgentMessage>.unmodifiable(
          group.where(
            (message) =>
                !isSessionLiveStateMessage(message) &&
                !isSessionTelemetryMessage(message),
          ),
        ),
    ];
    final canonical = List<AgentMessage>.unmodifiable(
      canonicalGroups.expand((group) => group),
    );
    final transcript = List<AgentMessage>.unmodifiable(
      transcriptGroups.expand((group) => group),
    );
    return _TranscriptHistoryDerived(
      canonicalMessages: canonical,
      transcriptMessages: transcript,
      gaps: List.unmodifiable(gaps),
      transcriptGroups: transcriptGroups.isEmpty
          ? const [[]]
          : List.unmodifiable(transcriptGroups),
    );
  }

  final List<AgentMessage> canonicalMessages;
  final List<AgentMessage> transcriptMessages;
  final List<TranscriptHistoryGapSegment> gaps;
  final List<List<AgentMessage>> transcriptGroups;
}

final class _TranscriptHistoryPresentation {
  const _TranscriptHistoryPresentation({
    required this.optimisticPrompts,
    required this.clientKeys,
    required this.messages,
    required this.segments,
  });

  final List<SessionOptimisticPrompt> optimisticPrompts;
  final Map<String, String> clientKeys;
  final List<AgentMessage> messages;
  final List<List<AgentMessage>> segments;
}

final Expando<_SessionDetailProjection> _sessionDetailProjectionCache =
    Expando<_SessionDetailProjection>('session detail event projection');

/// One immutable reduction shared by every event-derived state getter.
///
/// `SessionDetailState` treats `events` as immutable. Keying this projection by
/// list identity lets metadata-only `copyWith` calls reuse the same reduction
/// while allowing the old state/list to be garbage-collected normally.
final class _SessionDetailProjection {
  _SessionDetailProjection({
    required this._events,
    required this.commands,
    required this.models,
    required this.agents,
    required this.modes,
    required this.latestDraft,
  });

  factory _SessionDetailProjection.fromEvents(List<WireEvent> events) {
    var latestCommands = const <SlashCommand>[];
    var latestModels = const <ModelOption>[];
    var latestAgents = const <AgentOption>[];
    var latestModes = const <ModeOption>[];
    DraftWireEvent? latestDraft;

    for (final event in events) {
      switch (event) {
        case CommandsWireEvent(commands: final nextCommands):
          latestCommands = List.unmodifiable(nextCommands);
        case OptionsWireEvent(
          models: final nextModels,
          agents: final nextAgents,
          modes: final nextModes,
        ):
          latestModels = List.unmodifiable(nextModels);
          latestAgents = List.unmodifiable(nextAgents);
          latestModes = List.unmodifiable(nextModes ?? const <ModeOption>[]);
        case DraftWireEvent():
          if (latestDraft == null || event.at >= latestDraft.at) {
            latestDraft = event;
          }
        case _:
          continue;
      }
    }

    return _SessionDetailProjection(
      events: events,
      commands: latestCommands,
      models: latestModels,
      agents: latestAgents,
      modes: latestModes,
      latestDraft: latestDraft,
    );
  }

  final List<WireEvent> _events;

  /// Written out when the Debug view first asks for them.
  late final List<String> eventSummaries = List<String>.unmodifiable(
    _events.map(describeWireEvent),
  );
  final List<SlashCommand> commands;
  final List<ModelOption> models;
  final List<AgentOption> agents;
  final List<ModeOption> modes;
  final DraftWireEvent? latestDraft;
}

// Local occurrence tokens have no wire or merge semantics. Two identical
// errors are two positions. Retaining a token never retains a page or body.
final _promptOccurrences = Expando<String>('prompt boundary');
const _occurrencePrefix = '@occurrence:';
int _nextPromptOccurrence = 0;

bool _promptContent(AgentMessage row) =>
    row.type != AgentMessageType.status &&
    row.type != AgentMessageType.runSummary &&
    row.type != AgentMessageType.metadataUpdate &&
    !isSessionLiveStateMessage(row) &&
    !isSessionTelemetryMessage(row);

String _promptPositionKey(AgentMessage row) =>
    stableTranscriptMessageKey(row) ??
    (_promptOccurrences[row] ??=
        '$_occurrencePrefix${_nextPromptOccurrence++}');

/// The last content row visible before a send. A summary can update at
/// its original position and cannot identify where the turn ended.
String? latestTranscriptAnchorKey(
  List<AgentMessage> messages, {
  bool skipQueued = false,
  Set<String> excluding = const {},
}) {
  for (final message in messages.reversed) {
    if (!_promptContent(message) || (skipQueued && message.userMessageQueued)) {
      continue;
    }
    final key = _promptPositionKey(message);
    if (!excluding.contains(key)) return key;
  }
  return null;
}

final class _PromptPositions {
  _PromptPositions(this.rows) {
    for (var i = 0; i < rows.length; i++) {
      if (_promptContent(rows[i])) byKey[_promptPositionKey(rows[i])] = i;
    }
  }

  final List<AgentMessage> rows;
  final byKey = <String, int>{};

  int? anchor(SessionOptimisticPrompt prompt) =>
      prompt.anchorMessageKey == null ? -1 : byKey[prompt.anchorMessageKey];

  int slot(SessionOptimisticPrompt prompt) =>
      anchor(prompt) ?? byKey[prompt.echoKey] ?? rows.length - 1;
}

typedef _PromptPlacement = ({
  SessionOptimisticPrompt prompt,
  int? slot,
  AgentMessage? echo,
  int? hide,
});

// Resolve both ends once. A contiguous page split is only a caching
// checkpoint: the override can sit in a different run from the hidden echo.
// A real gap cannot be crossed, so the known echo position wins there.
List<List<_PromptPlacement>> _placePrompts(
  List<SessionOptimisticPrompt> prompts,
  List<_PromptPositions> runs, {
  required List<bool> contiguousBefore,
}) {
  final placements = [for (final _ in runs) <_PromptPlacement>[]];
  if (runs.isEmpty) return placements;
  var floorRun = 0;
  var floorIndex = -1;
  for (final prompt in prompts) {
    if (!prompt._needsPlacement) continue;
    final key = prompt.echoKey;
    final source = key == null
        ? -1
        : runs.indexWhere((run) => run.byKey.containsKey(key));
    if (source < 0 && (prompt.isDelivered || !prompt.isLocal)) continue;
    var target = runs.indexWhere((run) => run.anchor(prompt) != null);
    if (target < 0) target = source < 0 ? runs.length - 1 : source;
    var slot = runs[target].slot(prompt);
    // A still-queued observer row may follow the closing work, but must
    // never jump ahead of older queue entries outside the tracking cap.
    if (!prompt.isLocal && !prompt.isDelivered) {
      final canonical = runs[source].byKey[key]!;
      if (target < source || (target == source && slot < canonical)) {
        target = source;
        slot = canonical;
      }
    }
    if (target < floorRun || (target == floorRun && slot < floorIndex)) {
      target = floorRun;
      slot = floorIndex;
    }
    if (source >= 0 && target != source) {
      final start = target < source ? target : source;
      final end = target < source ? source : target;
      if (contiguousBefore.getRange(start + 1, end + 1).contains(false)) {
        continue;
      }
    }
    floorRun = target;
    floorIndex = slot;
    final hidden = source < 0 ? null : runs[source].byKey[key];
    final echo = hidden == null ? null : runs[source].rows[hidden];
    if (source >= 0 && source != target) {
      placements[source].add((
        prompt: prompt,
        slot: null,
        echo: null,
        hide: hidden,
      ));
    }
    placements[target].add((
      prompt: prompt,
      slot: slot,
      echo: echo,
      hide: source == target ? hidden : null,
    ));
  }
  return placements;
}

List<AgentMessage> _projectPrompts(
  List<AgentMessage> transcriptMessages,
  List<_PromptPlacement> placements,
  Map<String, String> clientKeys,
) {
  if (placements.isEmpty && clientKeys.isEmpty) return transcriptMessages;
  final suppressedIndices = <int>{};
  final rowsBySlot = <int, List<AgentMessage>>{};
  for (final placement in placements) {
    final (:prompt, :slot, :echo, :hide) = placement;
    if (hide != null) suppressedIndices.add(hide);
    if (slot == null) continue;
    final row = echo == null
        ? prompt.toAgentMessage()
        : !prompt.isLocal || echo.userMessageClientKey != null
        ? echo
        : AgentMessage(
            type: echo.type,
            id: echo.id,
            seq: echo.seq,
            parentId: echo.parentId,
            timestamp: echo.timestamp,
            raw: <String, dynamic>{
              ...echo.raw,
              'clientKey': prompt.clientMessageId,
            },
          );
    (rowsBySlot[slot] ??= []).add(row);
  }

  AgentMessage canonicalRow(int index) {
    final message = transcriptMessages[index];
    if (clientKeys.isEmpty ||
        message.type != AgentMessageType.userMessage ||
        message.raw['clientKey'] is String) {
      return message;
    }
    final key = stableTranscriptMessageKey(message);
    final clientKey = key == null ? null : clientKeys[key];
    if (clientKey == null) return message;
    return AgentMessage(
      type: message.type,
      id: message.id,
      seq: message.seq,
      parentId: message.parentId,
      timestamp: message.timestamp,
      raw: <String, dynamic>{...message.raw, 'clientKey': clientKey},
    );
  }

  return List<AgentMessage>.unmodifiable([
    ...?rowsBySlot[-1],
    for (var i = 0; i < transcriptMessages.length; i++) ...[
      if (!suppressedIndices.contains(i)) canonicalRow(i),
      ...?rowsBySlot[i],
    ],
  ]);
}

/// Upper bound before the lightweight debug/control event log is compacted.
const int kMaxRetainedSessionDetailEvents = 256;

/// Recent debug summaries retained after compaction.
const int kRetainedSessionDetailDebugEvents = 32;

/// Whether a paging failure cannot be resolved by retrying the same source.
///
/// `HISTORY_PAGE_SOURCE_CHANGED` is deliberately absent (H1b): a session that
/// was still writing while its history was indexed is the ordinary condition
/// for an active agent, and the next attempt reads a newer prefix. Measured
/// resource limits, an unversionable source, and a refused position (see
/// [isHistoryCursorRefusalCode]) are terminal.
bool isTerminalHistoryPageErrorCode(String? code) =>
    isHistoryCursorRefusalCode(code) ||
    const {
      'HISTORY_PAGE_RESOURCE_LIMIT',
      'HISTORY_PAGE_SOURCE_UNVERSIONED',
      'HISTORY_PAGE_CLIENT_RESOURCE_LIMIT',
    }.contains(code);

/// Whether a history page that failed with [code] may succeed if asked for
/// again from the same position after a pause: it timed out, the transport
/// dropped it, the broker was busy, or the source was still being written.
/// A refusal, a limit, a malformed answer (no code) or being offline is not:
/// a limit needs a smaller page or the reader's decision, and a reconnect
/// starts over anyway.
bool isTransientHistoryPageErrorCode(String? code) => const {
  'HISTORY_PAGE_TIMEOUT',
  'HISTORY_PAGE_TRANSPORT',
  'HISTORY_PAGE_SOURCE_CHANGED',
  kHistoryPageNoProgressCode,
  'RATE_LIMITED',
}.contains(code);

/// The failure this client records for a history page that brought no rows
/// and ended where it was asked from (see
/// [TranscriptHistoryPageRejection.noProgress]). The broker sends no such
/// code; it names the answer, not a refusal.
const String kHistoryPageNoProgressCode = 'HISTORY_PAGE_CLIENT_NO_PROGRESS';

/// Whether a refusal names the history position itself: the source no longer
/// has it (rewritten, shrunk, or never issued). Asking again from the same
/// position cannot succeed, so paging from it (and toward it) stops until a
/// history frame replaces the window's positions; other positions page as
/// usual (see [SessionDetailState.historyPagingBlockedAt]).
bool isHistoryCursorRefusalCode(String? code) => const {
  'HISTORY_CURSOR_DIVERGED',
  'HISTORY_CURSOR_GONE',
  'HISTORY_CURSOR_INVALID',
}.contains(code);

/// Whether a history gap says the broker could not READ this history, rather
/// than that it replaced a stale cursor with a replay.
///
/// These two used to be presented identically, which is how one attach could
/// claim a full replay, the start of the session, and no messages at the same
/// time (H1c). A gap carrying one of these codes is a statement about the
/// broker's bounded readers — never about how much history the session has —
/// so it can neither prove the transcript is empty nor prove its start was
/// reached.
bool isHistoryUnavailableGapCode(String? code) => const {
  'HISTORY_PAGE_RESOURCE_LIMIT',
  'HISTORY_PAGE_SOURCE_CHANGED',
  'HISTORY_PAGE_SOURCE_UNVERSIONED',
}.contains(code);

/// Broker and client history page size used by H1.
const int kTranscriptHistoryPageMessages = 100;

/// Page-sized units in one active Session Detail's message budget. The window
/// enforces the derived message and decoded-byte budgets rather than a page
/// count, so a window never holds more rows than this many full pages.
const int kMaxActiveTranscriptPages = 5;

/// Hard active canonical-message count derived from the page budget.
const int kMaxActiveTranscriptMessages =
    kTranscriptHistoryPageMessages * kMaxActiveTranscriptPages;

/// Estimated decoded object/string budget for one active transcript window.
const int kMaxActiveTranscriptDecodedBytes = 4 * 1024 * 1024;

/// Capacity borrowed from the rendered window for one prompt-search reply.
const int kPromptNavigationScratchRows = 128;

/// Decoded scratch capacity; oversized navigation pages are retried smaller.
const int kPromptNavigationScratchBytes = 1024 * 1024;

/// Conservative decoded-memory estimate without JSON-encoding the transcript.
///
/// The estimate counts UTF-16 string storage plus collection/object overhead.
/// It is deterministic and intentionally errs high; it is a budget gate, not
/// a VM heap profiler.
int estimatedAgentMessageDecodedBytes(AgentMessage message) =>
    _estimatedDecodedValueBytes(message.raw);

int _estimatedDecodedValueBytes(Object? value) {
  if (value == null) return 8;
  if (value is bool || value is num) return 16;
  if (value is String) return 24 + value.length * 2;
  if (value is List<Object?>) {
    var bytes = 32 + value.length * 8;
    for (final item in value) {
      bytes += _estimatedDecodedValueBytes(item);
    }
    return bytes;
  }
  if (value is Map<Object?, Object?>) {
    var bytes = 64 + value.length * 24;
    for (final entry in value.entries) {
      bytes += _estimatedDecodedValueBytes(entry.key);
      bytes += _estimatedDecodedValueBytes(entry.value);
    }
    return bytes;
  }
  return 32 + value.toString().length * 2;
}

/// Appends one event to the lightweight debug/control log.
///
/// Transcript-bearing frames become summary-only placeholders immediately.
/// The canonical payload lives only in [TranscriptHistoryWindow], preventing
/// every older page from also being retained by the debug timeline.
List<WireEvent> appendSessionDetailEventLog(
  List<WireEvent> events,
  WireEvent event,
) => compactSessionDetailEvents([
  ...events,
  _sessionDetailDebugEvent(event),
]);

/// Compacts the debug/control log without rebuilding a transcript projection.
///
/// The newest debug summaries plus the latest compatibility, command, option,
/// and draft control frames survive. This function never walks message bodies,
/// estimates transcript bytes, or creates a synthetic non-contiguous history.
List<WireEvent> compactSessionDetailEvents(List<WireEvent> events) {
  if (events.length <= kMaxRetainedSessionDetailEvents) {
    return events;
  }

  final retainedIndexes = <int>{};
  final tailStart = (events.length - kRetainedSessionDetailDebugEvents).clamp(
    0,
    events.length,
  );
  for (var index = tailStart; index < events.length; index++) {
    retainedIndexes.add(index);
  }

  int? helloIndex;
  int? commandsIndex;
  int? optionsIndex;
  int? draftIndex;
  for (var index = 0; index < events.length; index++) {
    final event = events[index];
    switch (event) {
      case HelloWireEvent():
        helloIndex = index;
      case CommandsWireEvent():
        commandsIndex = index;
      case OptionsWireEvent():
        optionsIndex = index;
      case DraftWireEvent():
        final current = draftIndex == null
            ? null
            : events[draftIndex] as DraftWireEvent;
        if (current == null || event.at >= current.at) {
          draftIndex = index;
        }
      case _:
        break;
    }
  }
  retainedIndexes.addAll([
    if (helloIndex != null) helloIndex,
    if (commandsIndex != null) commandsIndex,
    if (optionsIndex != null) optionsIndex,
    if (draftIndex != null) draftIndex,
  ]);
  final ordered = retainedIndexes.toList()..sort();
  return List<WireEvent>.unmodifiable(<WireEvent>[
    for (final index in ordered) _sessionDetailDebugEvent(events[index]),
  ]);
}

WireEvent _sessionDetailDebugEvent(WireEvent event) {
  final sourceKind = switch (event) {
    HistoryWireEvent() => 'history',
    HistoryPageWireEvent() => 'history-page',
    MessageWireEvent() => 'message',
    _ => null,
  };
  if (sourceKind == null) return event;
  return UnknownWireEvent(
    kind: 'debug-$sourceKind',
    raw: <String, dynamic>{
      'kind': 'debug-$sourceKind',
      'sourceKind': sourceKind,
      'summary': describeWireEvent(event),
    },
  );
}

/// Stable reduction identity for one canonical message, or `null` when the
/// message carries no upsertable identity.
///
/// This is the key the projection dedupes/merges by, and the key optimistic
/// prompts anchor their insertion boundary to. `clientKey` is deliberately not
/// part of it: echo correlation is not canonical identity.
String? stableTranscriptMessageKey(AgentMessage message) {
  String? nonEmpty(Object? value) =>
      value is String && value.isNotEmpty ? value : null;

  // Preserve the raw discriminator for forward-compatible messages. Mapping
  // every future type to `unknown` would otherwise merge unrelated messages
  // that happen to reuse the same key/id namespace.
  final typeKey = nonEmpty(message.raw['type']) ?? message.type.wireValue;
  // A Drive connection can supply a provisional key that a cold replay
  // cannot recover. The native delivery identity is common to both.
  final steeringId = message.userMessageSteeringId;
  if (steeringId != null) return '$typeKey:steer:$steeringId';
  final rawKey = nonEmpty(message.raw['key']);
  if (rawKey != null) return '$typeKey:key:$rawKey';
  // A steering event names its native row inside its payload (the wire's
  // `SteeringMessagePayload.key`). Without reading it a steering row had no
  // identity: a replay of it could not be told from a new one, and claimed a
  // second pending send with the same words.
  if (message.eventName == kSteeringMessageEvent) {
    final payload = message.raw['payload'];
    final steeringKey = payload is Map ? nonEmpty(payload['key']) : null;
    if (steeringKey != null) return '$typeKey:steering:$steeringKey';
  }
  // Peer deliveries keep their native identity across live/history replay.
  if (message.eventName == kPeerMessageEvent) {
    final payload = message.raw['payload'];
    final peerKey = payload is Map ? nonEmpty(payload['key']) : null;
    if (peerKey != null) return '$typeKey:peer:$peerKey';
  }
  final requestId = nonEmpty(message.raw['requestId']);
  if (requestId != null) {
    return '$typeKey:request:$requestId';
  }
  final callId = nonEmpty(message.raw['callId']);
  if (callId != null) return '$typeKey:call:$callId';
  if (message.type == AgentMessageType.fileArtifact) {
    final artifactIdentity =
        nonEmpty(message.raw['artifactKey']) ??
        nonEmpty(message.raw['contentHash']) ??
        nonEmpty(message.raw['path']) ??
        nonEmpty(message.raw['name']);
    if (artifactIdentity != null) {
      return '$typeKey:artifact:$artifactIdentity';
    }
  }
  final id = nonEmpty(message.id);
  return id == null ? null : '$typeKey:id:$id';
}

/// Whether a row is a unique, order-stable transcript row that may relate
/// POSITIONS between an incremental frame and the retained tail.
///
/// Latest-wins state/telemetry rows (status ticks, run summaries, task/goal
/// state, metadata updates, token counts) restate one upsert key throughout a
/// session, so a key match proves identity but not position: anchoring on
/// them mapped dozens of old retained positions onto one new frame index and
/// spliced the retained transcript into the middle of the frame's turn (the
/// 2026-08-28 Codex reconnect scramble). They still deduplicate by key —
/// see [reconcileTranscriptHistoryDelta] — but never carry position.
/// `terminal-output` and `event` are conservatively excluded too: a missed
/// anchor merely loses a hint, while a false one reorders the transcript.
/// Unknown/future types default to non-anchor for the same reason.
bool _isReconcilePositionAnchor(AgentMessage message) => switch (message.type) {
  AgentMessageType.userMessage ||
  AgentMessageType.modelOutput ||
  AgentMessageType.thinking ||
  AgentMessageType.toolCall ||
  AgentMessageType.toolResult ||
  AgentMessageType.fsEdit ||
  AgentMessageType.fileArtifact ||
  AgentMessageType.permissionRequest ||
  AgentMessageType.permissionResolved ||
  AgentMessageType.questionRequest ||
  AgentMessageType.questionResolved ||
  AgentMessageType.notice ||
  AgentMessageType.historyReset ||
  AgentMessageType.error => true,
  _ => false,
};

/// Keeps only the LAST restatement of each latest-wins key.
///
/// Run summaries, state panels, and telemetry restate one upsert key
/// throughout a session; a raw frame can carry many copies. Collapsing to the
/// last copy keeps one canonical reading whose newest value sits late enough
/// to survive the bounded tail trim — the same emission rule
/// [reconcileTranscriptHistoryDeltaDetailed] applies. Anchor rows and keyless
/// rows pass through untouched, in order.
List<AgentMessage> _collapseLatestWinsRestatements(
  List<AgentMessage> messages,
) {
  final lastIndexByKey = <String, int>{};
  for (var index = 0; index < messages.length; index++) {
    final message = messages[index];
    final key = stableTranscriptMessageKey(message);
    if (key == null || _isReconcilePositionAnchor(message)) continue;
    lastIndexByKey[key] = index;
  }
  final collapsed = <AgentMessage>[];
  for (var index = 0; index < messages.length; index++) {
    final message = messages[index];
    final key = stableTranscriptMessageKey(message);
    if (key != null &&
        !_isReconcilePositionAnchor(message) &&
        lastIndexByKey[key] != index) {
      continue;
    }
    collapsed.add(message);
  }
  return collapsed;
}

/// Reconciles one authoritative incremental history frame into a retained
/// tail, returning the merged sequence in native/source order.
///
/// Two identity roles are deliberately separate:
///
/// - UPSERT identity: every stable key relates copies of one logical row, so
///   a retained copy merges into the frame's copy (see
///   [mergeStableTranscriptMessage]) instead of surviving as a duplicate.
/// - POSITIONAL anchor: only rows passing [_isReconcilePositionAnchor] may
///   relate positions between the sequences. A retained anchor row merges at
///   its FRAME position, so a malformed retained order is repaired rather
///   than preserved.
///
/// A frame row the retained tail never saw — missed live delivery, cache
/// restore — returns to its authoritative position between the shared anchor
/// neighbors instead of appending behind an already-retained later row. A
/// retained row the frame does not cover keeps its relative order and its
/// position after the same shared anchor predecessor; the frame carries no
/// evidence about it, and order is never inferred from timestamps, text, or
/// arrival timing. Rows without stable keys cannot be related across the
/// sequences and keep frame/arrival order.
///
/// A latest-wins row is emitted at its LAST frame occurrence, so the newest
/// state survives the bounded tail trim exactly as a raw reset frame's late
/// re-emission does; an anchor row keeps its first occurrence and absorbs
/// later frame copies.
///
/// When the frame shares no anchor with the retained tail there is no
/// authoritative anchor relating the two sequences, so the frame appends —
/// the same outcome live delivery would have produced — while covered
/// latest-wins rows still deduplicate into the frame's copies.
List<AgentMessage> reconcileTranscriptHistoryDelta({
  required List<AgentMessage> retained,
  required List<AgentMessage> frame,
}) => reconcileTranscriptHistoryDeltaDetailed(
  retained: retained,
  frame: frame,
).messages;

/// [reconcileTranscriptHistoryDelta] plus the staleness verdict the caller
/// needs before folding the frame's state into latest-wins projections.
///
/// An uncursored snapshot (hub resync) carries no position claim, so the
/// reconciliation itself decides whether it is current: a frame is
/// SUPERSEDED when at least one retained anchor row is covered by it and a
/// retained anchor row it does NOT cover sits after the last covered one —
/// the retained tail demonstrably extends past the frame's end. That is the
/// shape of a snapshot read before rows the client already holds existed (a
/// resync racing live delivery, or an outdated snapshot). An authoritative
/// current snapshot covers every retained anchor through its own end, so
/// nothing retained extends past it. For a superseded frame the retained
/// copy of each covered latest-wins row wins the merge — its reading is
/// newer — and the caller must not fold the frame's state/telemetry
/// restatements over projections built from those newer rows. Order is still
/// taken from the frame for the region it covers; recency is never inferred
/// from timestamps or arrival timing, only from this coverage evidence.
///
/// [isLiveRow] names the retained rows no frame has vouched for (received
/// live past the tail's broker block, or kept inside it as rows its reload
/// does not return). Those after the newest retained row the frame places
/// arrived after everything the frame covers: they follow the whole frame,
/// so its rows — including state or telemetry restatements and rows the tail
/// missed, which have no place among the live rows — end its range before
/// them. Without it (no block to tell them apart) they keep their place after
/// that row.
///
/// [isFixedRow] names the retained rows whose place a frame vouched for (the
/// tail's broker block, less the rows its reload does not return). Only those
/// relate positions: a row delivered live may sit where it was shown rather
/// than where it was saved (a prompt shown when sent and saved once the agent
/// took it), so a fixed row the frame does not cover keeps its place after the
/// last FIXED row the frame places, not after such a row, and a restated row
/// without a key is matched between fixed rows only. Without it every retained
/// row counts.
///
/// A row without a place of its own was shown before every placed row after
/// it, so it goes no later than the earliest place one of them takes,
/// whatever the row before it placed: a prompt shown queued and taken later
/// sits where it was shown but is saved after rows shown after it, and the
/// rows that followed it on screen stay before those.
({List<AgentMessage> messages, bool frameSuperseded, int lastFrameIndex})
reconcileTranscriptHistoryDeltaDetailed({
  required List<AgentMessage> retained,
  required List<AgentMessage> frame,
  bool Function(int retainedIndex)? isLiveRow,
  bool Function(int retainedIndex)? isFixedRow,
}) {
  if (frame.isEmpty) {
    return (
      messages: List<AgentMessage>.of(retained),
      frameSuperseded: false,
      lastFrameIndex: -1,
    );
  }
  // Where each key's merged row will be emitted, and separately where anchor
  // keys carry position. An anchor key keeps its first occurrence; a
  // latest-wins key is emitted at its last restatement.
  final emitIndexByKey = <String, int>{};
  final anchorIndexByKey = <String, int>{};
  for (var index = 0; index < frame.length; index++) {
    final message = frame[index];
    final key = stableTranscriptMessageKey(message);
    if (key == null) continue;
    if (_isReconcilePositionAnchor(message)) {
      emitIndexByKey.putIfAbsent(key, () => index);
      anchorIndexByKey.putIfAbsent(key, () => index);
    } else {
      emitIndexByKey[key] = index;
    }
  }
  final retainedByKey = <String, AgentMessage>{};
  // Retained rows without a key that the frame restates (see
  // [_matchRestatedKeylessRows]): retained index -> frame index.
  final keylessRestated = _matchRestatedKeylessRows(
    retained: retained,
    frame: frame,
    anchorIndexByKey: anchorIndexByKey,
    isFixedRow: isFixedRow,
  );
  // A matched occurrence keeps the same local boundary through a delta.
  // This does not promote equal bodies to stable transcript identities.
  _carryPromptOccurrences(retained, frame, keylessRestated);
  // The newest retained row whose place the frame names: a covered anchor or
  // a restated keyless row. Live rows after it arrived after everything the
  // frame covers, so they follow the whole frame (see `trailing` below).
  var lastPlacedRetainedIndex = -1;
  for (var r = 0; r < retained.length; r++) {
    final key = stableTranscriptMessageKey(retained[r]);
    if (key == null
        ? keylessRestated.containsKey(r)
        : anchorIndexByKey.containsKey(key)) {
      lastPlacedRetainedIndex = r;
    }
  }
  bool fixed(int r) => isFixedRow == null || isFixedRow(r);
  // The earliest group a placed row after each retained row joins, or
  // frame.length when none follows it: a row the frame places at index i is
  // emitted just after group i - 1, and an uncovered fixed row joins the
  // group after the last fixed row the frame places.
  final placedAfter = List<int>.filled(retained.length, frame.length);
  {
    final placedAt = List<int?>.filled(retained.length, null);
    var fixedSoFar = -1;
    for (var r = 0; r < retained.length; r++) {
      final row = retained[r];
      final key = stableTranscriptMessageKey(row);
      final at = key == null ? keylessRestated[r] : anchorIndexByKey[key];
      if (at != null) {
        placedAt[r] = at - 1;
        if (fixed(r)) fixedSoFar = at;
      } else if (fixed(r) &&
          (key == null || !emitIndexByKey.containsKey(key))) {
        placedAt[r] = fixedSoFar;
      }
    }
    var earliest = frame.length;
    for (var r = retained.length - 1; r >= 0; r--) {
      placedAfter[r] = earliest;
      final at = placedAt[r];
      if (at != null && at < earliest) earliest = at;
    }
  }
  // Uncovered retained rows grouped by the frame index of their nearest
  // placed predecessor (-1 when none precedes them), and the rows after the
  // last placed one.
  final uncoveredAfter = <int, List<AgentMessage>>{};
  final trailing = <AgentMessage>[];
  // Where the previous retained row went: the frame index it was placed at,
  // or the group it joined. A row without a fixed place goes with the row
  // before it, one with a fixed place after the last fixed row the frame
  // places (see [isFixedRow]).
  var previousGroup = -1;
  var lastFixedCoveredFrameIndex = -1;
  var lastCoveredAnchorRetainedIndex = -1;
  var lastUncoveredAnchorRetainedIndex = -1;
  for (var r = 0; r < retained.length; r++) {
    final row = retained[r];
    final key = stableTranscriptMessageKey(row);
    final restatedAt = key == null ? keylessRestated[r] : null;
    if (restatedAt != null) {
      // The frame's copy is emitted in its place. It places the rows after
      // it, but it is no evidence that the retained tail extends past the
      // frame: equal content is not identity.
      previousGroup = restatedAt;
      if (fixed(r)) lastFixedCoveredFrameIndex = restatedAt;
      continue;
    }
    final emitIndex = key == null ? null : emitIndexByKey[key];
    if (key == null || emitIndex == null) {
      if (isLiveRow != null && r > lastPlacedRetainedIndex && isLiveRow(r)) {
        trailing.add(row);
      } else {
        final group = fixed(r)
            ? lastFixedCoveredFrameIndex
            : previousGroup < placedAfter[r]
            ? previousGroup
            : placedAfter[r];
        (uncoveredAfter[group] ??= <AgentMessage>[]).add(row);
        previousGroup = group;
      }
      // A provisional queue overlay is not durable evidence that a
      // frame ending the current run is stale. Delivery still counts.
      if (_isReconcilePositionAnchor(row) && !_isQueuedPrompt(row)) {
        lastUncoveredAnchorRetainedIndex = r;
      }
      continue;
    }
    retainedByKey[key] = row;
    final anchorIndex = anchorIndexByKey[key];
    if (anchorIndex != null) {
      // A prompt shown when sent is saved where the agent took it, after the
      // rows shown after it: it places none of them.
      if (!_isQueuedPrompt(row)) previousGroup = anchorIndex;
      if (fixed(r)) lastFixedCoveredFrameIndex = anchorIndex;
      lastCoveredAnchorRetainedIndex = r;
    }
    // A covered latest-wins row is absorbed by the frame's restatement: it
    // neither moves the position cursor nor survives as a duplicate.
  }
  final frameSuperseded =
      lastCoveredAnchorRetainedIndex >= 0 &&
      lastUncoveredAnchorRetainedIndex > lastCoveredAnchorRetainedIndex;
  final merged = <AgentMessage>[];
  final mergedIndexByKey = <String, int>{};
  void emitUncovered(int frameIndex) {
    final rows = uncoveredAfter[frameIndex];
    if (rows != null) merged.addAll(rows);
  }

  // Merged index of the newest row the frame itself placed: everything up to
  // it is a frame row or sits between frame rows, so it lies inside the
  // frame's durable range.
  var lastFrameIndex = -1;
  emitUncovered(-1);
  for (var index = 0; index < frame.length; index++) {
    final message = frame[index];
    final key = stableTranscriptMessageKey(message);
    if (key == null) {
      lastFrameIndex = merged.length;
      merged.add(message);
      emitUncovered(index);
      continue;
    }
    final existingMergedIndex = mergedIndexByKey[key];
    if (existingMergedIndex != null) {
      merged[existingMergedIndex] = mergeStableTranscriptMessage(
        merged[existingMergedIndex],
        message,
      );
      if (existingMergedIndex > lastFrameIndex) {
        lastFrameIndex = existingMergedIndex;
      }
    } else if (emitIndexByKey[key] == index) {
      final previous = retainedByKey[key];
      mergedIndexByKey[key] = merged.length;
      final AgentMessage row;
      if (previous == null) {
        row = message;
      } else if (frameSuperseded && anchorIndexByKey[key] == null) {
        // The frame is superseded and this is a latest-wins key: the retained
        // reading is newer, so the merge direction flips.
        row = mergeStableTranscriptMessage(message, previous);
      } else {
        row = mergeStableTranscriptMessage(previous, message);
      }
      lastFrameIndex = merged.length;
      merged.add(row);
    }
    // An earlier copy of a latest-wins key is superseded by the frame's later
    // restatement and deliberately not emitted.
    emitUncovered(index);
  }
  // Live rows that arrived after everything the frame covers (see
  // [isLiveRow]).
  merged.addAll(trailing);
  return (
    messages: List<AgentMessage>.unmodifiable(merged),
    frameSuperseded: frameSuperseded,
    lastFrameIndex: lastFrameIndex,
  );
}

void _carryPromptOccurrences(
  List<AgentMessage> retained,
  List<AgentMessage> frame,
  Map<int, int> matches,
) {
  for (final match in matches.entries) {
    final token = _promptOccurrences[retained[match.key]];
    if (token != null) _promptOccurrences[frame[match.value]] = token;
  }
}

/// Retained rows without a stable key that [frame] restates, as retained
/// index -> frame index.
///
/// A row without a key (a token count, a status tick, an error) cannot be
/// related by identity, so without this a frame restating one the tail
/// already holds kept both copies. A frame row matches a retained row of the
/// same content that lies where the frame puts it: after the retained copy of
/// the frame's previous covered anchor (and after the previous match), and
/// before the retained copy of its next one. Matching is monotone, one to
/// one, and only among retained rows the frame does not otherwise cover —
/// the same containment the broker applies when it replays rows a resync
/// raced.
///
/// Only anchors with a fixed place (see [isFixedRow]) bound a match. A row
/// received live sits where it arrived, which need not be where it was saved:
/// a prompt shown when sent and saved after the rows that followed it would
/// otherwise put an error card shown after it out of reach of the frame's
/// copy, and the card would be held twice.
Map<int, int> _matchRestatedKeylessRows({
  required List<AgentMessage> retained,
  required List<AgentMessage> frame,
  required Map<String, int> anchorIndexByKey,
  bool Function(int retainedIndex)? isFixedRow,
}) {
  final keyless = <int, String>{};
  for (var r = 0; r < retained.length; r++) {
    if (stableTranscriptMessageKey(retained[r]) == null) {
      keyless[r] = _keylessRowSignature(retained[r]);
    }
  }
  if (keyless.isEmpty) return const {};
  // Retained index of each anchor key the frame places, where that retained
  // row has a fixed place.
  final retainedAnchorAt = <String, int>{};
  for (var r = 0; r < retained.length; r++) {
    final key = stableTranscriptMessageKey(retained[r]);
    if (key != null &&
        anchorIndexByKey.containsKey(key) &&
        (isFixedRow == null || isFixedRow(r))) {
      retainedAnchorAt.putIfAbsent(key, () => r);
    }
  }
  // For each frame index, the retained index of the next covered anchor in
  // frame order (retained.length when none follows).
  final nextAnchorAt = List<int>.filled(frame.length + 1, retained.length);
  for (var index = frame.length - 1; index >= 0; index--) {
    final key = stableTranscriptMessageKey(frame[index]);
    final at = key == null || anchorIndexByKey[key] != index
        ? null
        : retainedAnchorAt[key];
    nextAnchorAt[index] = at ?? nextAnchorAt[index + 1];
  }
  final matched = <int, int>{};
  var after = -1;
  for (var index = 0; index < frame.length; index++) {
    final message = frame[index];
    final key = stableTranscriptMessageKey(message);
    if (key != null) {
      final at = anchorIndexByKey[key] == index ? retainedAnchorAt[key] : null;
      if (at != null && at > after) after = at;
      continue;
    }
    final signature = _keylessRowSignature(message);
    final before = nextAnchorAt[index + 1];
    for (var r = after + 1; r < before && r < retained.length; r++) {
      if (keyless[r] == signature && !matched.containsKey(r)) {
        matched[r] = index;
        after = r;
        break;
      }
    }
  }
  return matched;
}

/// The content of a row without a stable key, independent of how its fields
/// were ordered on the wire.
String _keylessRowSignature(AgentMessage message) =>
    jsonEncode(_canonicalJsonValue(message.raw));

Object? _canonicalJsonValue(Object? value) {
  if (value is Map) {
    final entries = [
      for (final entry in value.entries) ('${entry.key}', entry.value),
    ]..sort((a, b) => a.$1.compareTo(b.$1));
    return <String, Object?>{
      for (final (key, item) in entries) key: _canonicalJsonValue(item),
    };
  }
  if (value is List) {
    return [for (final item in value) _canonicalJsonValue(item)];
  }
  return value;
}

/// Merges two canonical emissions with the same non-text identity.
AgentMessage mergeStableTranscriptMessage(
  AgentMessage previous,
  AgentMessage incoming,
) {
  // A question's answer, once known, stays known. Its card can close before
  // the answer is read back (the terminal's own picker took the question), and
  // the resolution that carries the answer can come first or second.
  if (incoming.type == AgentMessageType.questionResolved &&
      incoming.raw['answers'] == null &&
      previous.type == AgentMessageType.questionResolved &&
      previous.raw['answers'] != null) {
    return AgentMessage(
      type: incoming.type,
      id: incoming.id ?? previous.id,
      seq: incoming.seq ?? previous.seq,
      parentId: incoming.parentId ?? previous.parentId,
      timestamp: incoming.timestamp ?? previous.timestamp,
      raw: <String, dynamic>{
        ...incoming.raw,
        'answers': previous.raw['answers'],
      },
    );
  }
  // A stale page or native update can contain a reservation after completion.
  // Filling a slot is monotonic: a reservation never erases a completed result.
  if (incoming.type == AgentMessageType.toolResult &&
      incoming.raw['historySlot'] == true &&
      incoming.raw['pending'] == true &&
      previous.raw['historySlot'] == true &&
      previous.raw['pending'] == false) {
    return previous;
  }
  if (incoming.type == AgentMessageType.toolResult &&
      incoming.raw['pending'] == true &&
      incoming.raw['reloadCursor'] == null &&
      previous.raw['reloadCursor'] is String) {
    return AgentMessage.fromJson({
      ...incoming.raw,
      'reloadCursor': previous.raw['reloadCursor'],
    });
  }
  if (incoming.type == AgentMessageType.userMessage) {
    if (incoming.userMessageQueued &&
        previous.userMessageOpensTurn &&
        previous.raw['turnId'] != null) {
      return previous;
    }
    // A delivered/replayed re-emit of the same user row can lack the app-send
    // correlation its first (stamped) emission carried; dropping it would
    // change the row's display identity mid-transition. Carry it forward.
    final previousClientKey = previous.raw['clientKey'];
    if (previousClientKey is String &&
        previousClientKey.isNotEmpty &&
        incoming.raw['clientKey'] is! String) {
      return AgentMessage(
        type: incoming.type,
        id: incoming.id ?? previous.id,
        seq: incoming.seq ?? previous.seq,
        parentId: incoming.parentId ?? previous.parentId,
        timestamp: incoming.timestamp ?? previous.timestamp,
        raw: <String, dynamic>{...incoming.raw, 'clientKey': previousClientKey},
      );
    }
    return incoming;
  }
  if (incoming.type != AgentMessageType.modelOutput &&
      incoming.type != AgentMessageType.thinking) {
    return incoming;
  }

  final incomingText = incoming.raw['text'];
  if (incomingText is String) return _withCarriedFinality(previous, incoming);

  final delta = incoming.raw['delta'];
  if (delta is String && previous.raw['bodyTruncated'] == true) {
    // A shortened body is a prefix of text this client no longer holds, so a
    // continuation cannot be appended to it truthfully. Keep the flagged
    // preview until a full-text restatement replaces it, carrying completion.
    if (incoming.raw['final'] != true || previous.raw['final'] == true) {
      return previous;
    }
    return AgentMessage(
      type: previous.type,
      id: previous.id,
      seq: incoming.seq ?? previous.seq,
      parentId: previous.parentId,
      timestamp: incoming.timestamp ?? previous.timestamp,
      raw: <String, dynamic>{...previous.raw, 'final': true},
    );
  }
  if (delta is! String) {
    final previousText = previous.raw['text'];
    if (previousText is! String) return incoming;
    final raw = <String, dynamic>{...previous.raw, ...incoming.raw}
      ..['text'] = previousText
      ..remove('delta');
    return AgentMessage(
      type: incoming.type,
      id: incoming.id ?? previous.id,
      seq: incoming.seq ?? previous.seq,
      parentId: incoming.parentId ?? previous.parentId,
      timestamp: incoming.timestamp ?? previous.timestamp,
      raw: raw,
    );
  }

  final previousText = previous.raw['text'];
  final previousDelta = previous.raw['delta'];
  final accumulated = StringBuffer(
    previousText is String
        ? previousText
        : previousDelta is String
        ? previousDelta
        : '',
  )..write(delta);
  final raw = <String, dynamic>{...previous.raw, ...incoming.raw}
    ..['text'] = accumulated.toString()
    ..remove('delta');
  return AgentMessage(
    type: incoming.type,
    id: incoming.id ?? previous.id,
    seq: incoming.seq ?? previous.seq,
    parentId: incoming.parentId ?? previous.parentId,
    timestamp: incoming.timestamp ?? previous.timestamp,
    raw: raw,
  );
}

/// [incoming] carrying the completion [previous] established, if it dropped it.
///
/// A catch-up copy of a still-live buffer restates a message that has already
/// completed, without repeating the `final` marker. Adopting it verbatim would
/// take a finished answer back out of read-aloud and Copy aggregation and out
/// of the turn projection's completed set, even though nothing about the
/// message changed. No adapter walks a completed message back to streaming, so
/// keeping the completion is the direction that cannot lose information.
AgentMessage _withCarriedFinality(
  AgentMessage previous,
  AgentMessage incoming,
) {
  if (previous.raw['final'] != true || incoming.raw['final'] == true) {
    return incoming;
  }
  return AgentMessage(
    type: incoming.type,
    id: incoming.id ?? previous.id,
    seq: incoming.seq ?? previous.seq,
    parentId: incoming.parentId ?? previous.parentId,
    timestamp: incoming.timestamp ?? previous.timestamp,
    raw: <String, dynamic>{...incoming.raw, 'final': true},
  );
}

/// Hard cap on retained delivered position holders.
///
/// A holder normally retires as soon as its echo's canonical position matches
/// the anchored slot (the common in-order delivery). Only an echo that arrived
/// out of order keeps its holder — and a session can't accumulate more than
/// this many of those before the oldest is released to its canonical position.
const int kMaxDeliveredOptimisticHolders = 8;

/// Upper bound on retained legacy echo → clientMessageId display-identity
/// associations ([SessionDetailState.transcriptClientKeys]).
const int kMaxRetainedTranscriptClientKeys = 64;

/// Retires delivered position holders whose work is done, oldest first.
///
/// Once the preceding run closes, the echo can stand on its own if no
/// content separates it from its anchor. Summaries and status updates are
/// transparent. A current history delta can also establish a different order
/// by covering the echo and all intervening content. A missing anchor or
/// echo leaves no position to enforce. Later sends inherit the released
/// echo as a lower bound so they stay in send order.
///
/// Out-of-order echoes keep their holders (that IS the display guarantee), but
/// never more than [kMaxDeliveredOptimisticHolders]: beyond the cap the oldest
/// delivered holder is released even unsettled, snapping that old echo to its
/// canonical position. Display identity survives retirement in all cases —
/// stamped echoes carry `clientKey` natively and legacy ones stay decorated
/// via [SessionDetailState.transcriptClientKeys].
///
/// Returns [prompts] (identical) when nothing retires.
List<SessionOptimisticPrompt> retireSettledOptimisticHolders(
  List<SessionOptimisticPrompt> prompts,
  List<AgentMessage> canonicalMessages, {
  List<AgentMessage>? authoritativeDelta,
}) {
  if (!prompts.any((p) => p.isDelivered || !p.isLocal)) return prompts;
  debugTranscriptHistoryWork?.retirementScans++;
  final positions = _PromptPositions(canonicalMessages);
  final indexByKey = positions.byKey;
  final frame = authoritativeDelta == null
      ? null
      : _PromptPositions(authoritativeDelta);

  // A delta that names only the echo cannot say which side of an unconfirmed
  // live reply it goes on. Require the frame to place all intervening content.
  bool provedOrder(int anchor, int echo) {
    if (frame == null || echo <= anchor) return false;
    var previous = -1;
    var covered = 0;
    for (var i = anchor + 1; i <= echo; i++) {
      final row = canonicalMessages[i];
      if (!_promptContent(row)) continue;
      final at = frame.byKey[_promptPositionKey(row)];
      if (at == null || at <= previous || frame.rows[at].userMessageQueued) {
        return false;
      }
      previous = at;
      covered++;
    }
    return covered > 1;
  }

  // Remote queue overlays have no outbox. Release references as soon as
  // their canonical row disappears and bound the number of dormant queues.
  var observed = 0;
  final expired = <SessionOptimisticPrompt>{};
  for (final prompt in prompts.reversed) {
    if (prompt.isLocal || prompt.isDelivered) continue;
    if (indexByKey.containsKey(prompt.echoKey)) {
      observed++;
      if (observed <= kMaxDeliveredOptimisticHolders) continue;
    }
    expired.add(prompt);
  }
  var result = expired.isEmpty
      ? prompts
      : prompts.where((p) => !expired.contains(p)).toList();
  var mutated = expired.isNotEmpty;

  // Removes result[index]; rows behind it anchored before the released echo
  // re-pin to the echo so they cannot jump in front of it.
  void release(int index) {
    final victim = result[index];
    final echoKey = victim.deliveredMessageKey!;
    final echoIndex = indexByKey[echoKey];
    result = [
      ...result.sublist(0, index),
      for (final p in result.sublist(index + 1))
        if (echoIndex != null && positions.slot(p) < echoIndex)
          p.reAnchoredTo(echoKey)
        else
          p,
    ];
    mutated = true;
  }

  // Oldest-first: a pending (or unsettled) head blocks retirement behind it,
  // preserving send order among the rendered rows.
  while (result.isNotEmpty) {
    final head = result.first;
    if (!head.isDelivered) break;
    final echoIndex = indexByKey[head.deliveredMessageKey!];
    if (echoIndex != null) {
      final anchorIndex = positions.anchor(head);
      if (head.awaitingTurnEnd ||
          (anchorIndex != null &&
              !provedOrder(anchorIndex, echoIndex) &&
              (echoIndex <= anchorIndex ||
                  canonicalMessages
                      .getRange(anchorIndex + 1, echoIndex)
                      .any(_promptContent)))) {
        break;
      }
    }
    release(0);
  }

  var delivered = result.where((p) => p.isDelivered).length;
  while (delivered > kMaxDeliveredOptimisticHolders) {
    release(result.indexWhere((p) => p.isDelivered));
    delivered--;
  }
  return mutated ? List<SessionOptimisticPrompt>.unmodifiable(result) : prompts;
}

/// Prior work that must finish before a queued send can open its turn.
/// A Drive run can have a live key and a separate transcript key on replay.
@immutable
final class SessionPromptRun {
  /// Tracks a single turn, including its other name across a reconnect.
  const SessionPromptRun(
    this.key, {
    this.alias,
    this.closed = false,
    this.hasEarlierPrompt = false,
  });

  /// Original run summary key.
  final String key;

  /// The same turn's replay or live key.
  final String? alias;

  /// Whether this run's terminal event has established a boundary.
  final bool closed;

  /// Another queued send gets the next run before this prompt.
  final bool hasEarlierPrompt;

  /// Whether a summary identifies this turn.
  bool matches(String candidate) => candidate == key || candidate == alias;
}

/// A prompt holding a stable logical transcript position.
///
/// The row exists from local acceptance until the transcript is replaced by an
/// authoritative replay. While pending it renders its own optimistic bubble;
/// once its canonical echo arrives it stays as a *position holder*: the echo's
/// canonical content renders at this row's anchored boundary even when the
/// echo reached the client after its own answer started streaming.
@immutable
final class SessionOptimisticPrompt {
  /// Creates an optimistic prompt row.
  const SessionOptimisticPrompt({
    required this.clientMessageId,
    required this.text,
    required this.sentAt,
    required this.queued,
    this.anchorMessageKey,
    this.deliveredMessageKey,
    this.queuedMessageKey,
    this.priorRun,
    this.fileNames = const [],
    this.accepted = false,
    this.beforeWindow = false,
  });

  /// A queue observed from another seat borrows only the position logic.
  /// Its canonical message owns the text, identity and lifetime.
  const SessionOptimisticPrompt.observedQueue({
    required String key,
    required this.anchorMessageKey,
    required this.priorRun,
  }) : clientMessageId = '',
       text = '',
       sentAt = 0,
       queued = true,
       queuedMessageKey = key,
       deliveredMessageKey = null,
       fileNames = const [],
       accepted = false,
       beforeWindow = false;

  /// Durable outbox correlation id. Empty for a queue observed remotely.
  final String clientMessageId;

  /// Only a local send may synthesize a row or decorate an echo.
  bool get isLocal => clientMessageId.isNotEmpty;

  /// Exact user-entered prompt text.
  final String text;

  /// Names of the files sent with it, for a message that may be only files.
  final List<String> fileNames;

  /// Local send timestamp in epoch milliseconds.
  final int sentAt;

  /// Whether broker state said a turn was already working at send time.
  final bool queued;

  /// Placement key of the last content row at acceptance or queue release.
  /// Null means there was no content before this send.
  final String? anchorMessageKey;

  bool get _hasOccurrenceAnchor =>
      anchorMessageKey?.startsWith(_occurrencePrefix) ?? false;

  /// Stable key of the canonical echo that delivered this send, once known.
  ///
  /// While set, the projection renders that canonical message here (at the
  /// anchored boundary) instead of at its live arrival position, which is what
  /// keeps a delayed echo in front of its own answer.
  final String? deliveredMessageKey;

  /// The provisional queue echo correlates this send but opens no turn.
  final String? queuedMessageKey;

  /// Work this queued prompt is waiting behind.
  final SessionPromptRun? priorRun;

  /// Whether the broker confirmed that it has this send.
  final bool accepted;

  /// Whether a replay that starts after this send's boundary left it out.
  ///
  /// A send made while nothing ran is the next row after its boundary, so its
  /// place is then among the older rows, not at the end.
  final bool beforeWindow;

  /// Whether the row belongs to rows that are not loaded.
  bool get isOutOfWindow => accepted && beforeWindow;

  /// Records the broker's receipt. A send it takes only now ([again] is
  /// false) opens its turn now, whatever an earlier replay left out.
  SessionOptimisticPrompt acceptedByBroker({required bool again}) => _with(
    accepted: true,
    beforeWindow: beforeWindow && (again || accepted),
  );

  SessionOptimisticPrompt _with({bool? accepted, bool? beforeWindow}) =>
      SessionOptimisticPrompt(
        clientMessageId: clientMessageId,
        text: text,
        fileNames: fileNames,
        sentAt: sentAt,
        queued: queued,
        anchorMessageKey: anchorMessageKey,
        deliveredMessageKey: deliveredMessageKey,
        queuedMessageKey: queuedMessageKey,
        priorRun: priorRun,
        accepted: accepted ?? this.accepted,
        beforeWindow: beforeWindow ?? this.beforeWindow,
      );

  /// Notes whether a replay of [rows] starts after this send's boundary.
  SessionOptimisticPrompt replayedWith(
    List<AgentMessage> rows, {
    required bool hasEarlier,
  }) {
    final anchor = anchorMessageKey;
    if (!isLocal || isDelivered || queued || anchor == null) return this;
    if (beforeWindow || !hasEarlier || !rows.any(_promptContent)) return this;
    return rows.any(
          (row) => _promptContent(row) && _promptPositionKey(row) == anchor,
        )
        ? this
        : _with(beforeWindow: true);
  }

  /// The one canonical row occupying this send's slot, if present.
  String? get echoKey => deliveredMessageKey ?? queuedMessageKey;

  /// Whether the canonical echo for this send has arrived.
  bool get isDelivered => deliveredMessageKey != null;

  // An observed queue is already on screen in canonical order. While
  // the current run is open, tracking needs no presentation override.
  bool get _needsPlacement => isLocal || isDelivered || !awaitingTurnEnd;

  /// A queued delivery can precede the previous run's terminal event.
  bool get awaitingTurnEnd => priorRun?.closed == false;

  /// Moves the boundary without changing the send or receipt identity.
  SessionOptimisticPrompt reAnchoredTo(
    String? anchorMessageKey, {
    SessionPromptRun? run,
    bool clearRun = false,
  }) => SessionOptimisticPrompt(
    clientMessageId: clientMessageId,
    text: text,
    fileNames: fileNames,
    sentAt: sentAt,
    queued: queued,
    anchorMessageKey: anchorMessageKey,
    deliveredMessageKey: deliveredMessageKey,
    queuedMessageKey: queuedMessageKey,
    priorRun: clearRun ? null : run ?? priorRun,
    accepted: accepted,
    beforeWindow: beforeWindow,
  );

  /// An unstamped replay cannot claim a pending row on the earlier side
  /// of its send boundary.
  bool followsBoundary(List<AgentMessage> rows, AgentMessage candidate) {
    if (anchorMessageKey == null) return true;
    final key = stableTranscriptMessageKey(candidate);
    var seenCandidate = false;
    for (final row in rows) {
      if (identical(row, candidate) ||
          (key != null && stableTranscriptMessageKey(row) == key)) {
        seenCandidate = true;
      }
      if (_promptContent(row) && _promptPositionKey(row) == anchorMessageKey) {
        return !seenCandidate;
      }
    }
    // A capped replay or live-only error can omit the anchor. The old
    // transcript's claimed keys still rule out a replay of the original.
    return true;
  }

  /// Records a queue acknowledgement separately from actual delivery.
  SessionOptimisticPrompt matchedBy(
    String messageKey, {
    required bool waiting,
    String? runningKey,
  }) => SessionOptimisticPrompt(
    clientMessageId: clientMessageId,
    text: text,
    fileNames: fileNames,
    sentAt: sentAt,
    queued: queued || waiting,
    anchorMessageKey: anchorMessageKey,
    deliveredMessageKey: waiting ? null : messageKey,
    queuedMessageKey: waiting ? messageKey : queuedMessageKey,
    priorRun:
        priorRun ??
        (waiting && runningKey != null ? SessionPromptRun(runningKey) : null),
    accepted: accepted,
  );

  /// Creates the canonical renderer input without leaking transport concerns
  /// into widgets.
  ///
  /// `clientKey` carries the same correlation the canonical echo will, so the
  /// rendered row keeps one display identity across optimistic → queued →
  /// delivered.
  AgentMessage toAgentMessage() => AgentMessage.fromJson({
    'type': AgentMessageType.userMessage.wireValue,
    'key': 'optimistic:$clientMessageId',
    'clientKey': clientMessageId,
    'text': text,
    if (fileNames.isNotEmpty) kOptimisticFileNames: fileNames,
    'sentAt': sentAt,
    if (queued) 'queued': true,
  });
}

/// Visible progress for one locally dispatched long-running slash command.
@immutable
final class SessionCommandProgress {
  /// Creates command progress.
  const SessionCommandProgress({
    required this.name,
    required this.startedAt,
  });

  /// Normalized command name without a leading slash.
  final String name;

  /// Local dispatch timestamp in epoch milliseconds.
  final int startedAt;
}

/// Capability-gated REST actions exposed by `/api/agents` for a session tool.
class SessionAgentActions {
  /// Creates [SessionAgentActions].
  const SessionAgentActions({
    required this.canRenameNative,
    required this.canFork,
    required this.canClone,
    required this.canTranscriptExport,
    required this.canAttachFiles,
    this.canRenameDisplay = false,
    this.loaded = true,
    this.supportsObserve,
  });

  /// Builds action capabilities from broker [AgentInfo].
  factory SessionAgentActions.fromAgentInfo(AgentInfo agent) {
    return SessionAgentActions(
      canRenameNative: agent.canRenameNative,
      canRenameDisplay: agent.canRenameDisplay || agent.canRenameNative,
      canFork: agent.canFork,
      canClone: agent.canClone,
      canTranscriptExport: agent.canTranscriptExport,
      canAttachFiles: agent.capabilities.supportsNativeFileInput,
      supportsObserve: agent.capabilities.supportsObserve,
    );
  }

  /// Whether native rename is available.
  final bool canRenameNative;

  /// Whether the broker can rename the displayed title, natively or via alias.
  final bool canRenameDisplay;

  /// Whether native fork is available.
  final bool canFork;

  /// Whether native clone is available.
  final bool canClone;

  /// Whether transcript export is available.
  final bool canTranscriptExport;

  /// Whether the adapter truthfully accepts prompt attachments.
  final bool canAttachFiles;

  /// Whether a resident background transport can observe without authority.
  /// Null means the broker capability has not been established yet.
  final bool? supportsObserve;

  /// Whether these flags were read from a broker agent registry entry.
  ///
  /// False for the substituted all-false set applied when `/api/agents`
  /// failed or omitted the tool. Those flags keep every action disabled, but
  /// they mean "nothing is known" — copy must not present them as a
  /// permanent agent-type limitation.
  final bool loaded;
}

/// Transcript-export command phase.
enum TranscriptExportActionPhase {
  /// No export action in progress.
  idle,

  /// Calling broker preflight.
  preflighting,

  /// Preflight succeeded and the UI should confirm with the user.
  awaitingConfirmation,

  /// Calling broker export execution.
  exporting,

  /// Export succeeded and the returned artifact is available in Files.
  exported,

  /// Export failed.
  error,
}

/// State for the transcript export command.
class TranscriptExportActionState {
  /// Creates [TranscriptExportActionState].
  const TranscriptExportActionState({
    required this.phase,
    this.preflight,
    this.failure,
    this.errorCode,
  });

  /// Idle transcript export state.
  const TranscriptExportActionState.idle()
    : phase = TranscriptExportActionPhase.idle,
      preflight = null,
      failure = null,
      errorCode = null;

  /// Current phase.
  final TranscriptExportActionPhase phase;

  /// Last successful preflight response, if confirmation is pending.
  final TranscriptExportPreflightResponse? preflight;

  /// Classified failure behind an error phase, or null.
  ///
  /// Typed rather than a finished sentence: the status line is derived from
  /// [phase] by the export status mapper, and this carries the diagnostic
  /// for the "Technical details" disclosure.
  final LocalizedFailure? failure;

  /// Broker machine-readable error code, if any.
  final String? errorCode;

  /// Whether an export-related network action is in progress.
  bool get isBusy =>
      phase == TranscriptExportActionPhase.preflighting ||
      phase == TranscriptExportActionPhase.exporting;
}

/// Session action phase for rename/fork/clone affordances.
enum SessionActionPhase {
  /// No action in progress.
  idle,

  /// Broker request is in progress.
  inProgress,

  /// The action completed successfully.
  success,

  /// The action failed.
  failed,
}

/// A refusal this client decided for itself, before any broker request.
///
/// Carried instead of a message so the copy is resolved by the view, in the
/// user's current language, at build time. A controller cannot produce
/// localized text without resolving a locale outside the widget tree, and text
/// baked into state at refusal time would keep the language it was written in
/// after the user switches languages. Broker-relayed text keeps using
/// `SessionActionState.failure`, which carries a caught exception.
enum SessionActionRefusal {
  /// The session was spawned by another agent session, so it has no
  /// user-initiated fork point — its only writer is the parent session's run.
  ///
  /// Mirrors the broker's `SESSION_AGENT_OWNED` fork gate.
  agentOwnedSession,

  /// Rename attempted with no server connection.
  renameRequiresServer,

  /// The session's agent does not support native rename.
  renameUnsupported,

  /// The broker refused the rename.
  renameRejected,

  /// Fork attempted with no server connection.
  forkRequiresServer,

  /// The session's agent does not support fork.
  forkUnsupported,

  /// A fork is already running for this session.
  forkAlreadyRunning,

  /// The broker accepted the fork but named no new session.
  forkReturnedNothing,

  /// Clone attempted with no server connection.
  cloneRequiresServer,

  /// The session's agent does not support clone.
  cloneUnsupported,

  /// A clone is already running for this session.
  cloneAlreadyRunning,

  /// The broker accepted the clone but named no new session.
  cloneReturnedNothing,
}

/// Session action lifecycle for rename/fork/clone session operations.
class SessionActionState {
  /// Creates a [SessionActionState].
  const SessionActionState({
    required this.phase,
    this.failure,
    this.refusal,
    this.createdSessionId,
    this.createdSessionTitle,
  });

  /// Creates an idle action state.
  const SessionActionState.idle()
    : phase = SessionActionPhase.idle,
      failure = null,
      refusal = null,
      createdSessionId = null,
      createdSessionTitle = null;

  /// Current action phase.
  final SessionActionPhase phase;

  /// Classified failure behind a [SessionActionPhase.failed] action.
  ///
  /// Typed rather than a finished sentence so the view renders it in the
  /// active locale. Anything this client decides itself belongs in [refusal];
  /// this field is only for a caught exception.
  final LocalizedFailure? failure;

  /// Typed reason this action was refused locally, if it was.
  ///
  /// Takes precedence over [failure] when the view renders a status line.
  final SessionActionRefusal? refusal;

  /// Created session id from fork/clone actions.
  final String? createdSessionId;

  /// Created session title from fork/clone actions.
  final String? createdSessionTitle;

  /// Whether the action is currently in flight.
  bool get isBusy => phase == SessionActionPhase.inProgress;

  /// Whether the action completed successfully.
  bool get isSuccess => phase == SessionActionPhase.success;
}

/// Debug description for a typed [WireEvent].
String describeWireEvent(WireEvent event) {
  return switch (event) {
    HelloWireEvent(:final brokerVersion, :final compatibility) =>
      'hello: broker $brokerVersion (${compatibility.status.wireValue})',
    SessionWireEvent(:final info) =>
      'session: ${info.title.isNotEmpty ? info.title : info.id}',
    HistoryWireEvent(:final messages) =>
      'history: ${_countLabel(messages.length, 'message')}'
          '${_historicalResolutionLabel(messages)}',
    HistoryPageWireEvent(:final messages) =>
      'history page: ${_countLabel(messages.length, 'message')}',
    MessageWireEvent(:final message) => 'message: ${_describeMessage(message)}',
    CommandsWireEvent(:final commands) =>
      'commands: ${_countLabel(commands.length, 'command')}',
    OptionsWireEvent(:final models, :final agents, :final modes) =>
      'options: ${models.length} models, ${agents.length} agents, '
          '${modes?.length ?? 0} modes',
    NoticeWireEvent(:final message) => 'notice: $message',
    EndedWireEvent(:final reason) => 'ended: ${reason ?? 'no reason'}',
    ErrorWireEvent(:final message) => 'error: $message',
    DraftWireEvent(:final text) => 'draft: ${_describeDraft(text)}',
    AckWireEvent(:final ackKind) => 'ack: $ackKind',
    NackWireEvent(:final code) => 'nack: $code',
    AttachConflictWireEvent(:final reason, :final code) =>
      'attach conflict: $reason ($code)',
    UnknownWireEvent(:final kind, :final raw) =>
      raw['summary'] is String
          ? raw['summary']! as String
          : 'unknown: ${kind ?? 'missing kind'}',
  };
}

/// Identity evidence for one canonical message, for the gated Debug timeline.
///
/// Enough to tell whether two rows are one message or two — which is the whole
/// question when saved history and a still-live copy overlap at an attach
/// boundary — without putting transcript text on screen. Text is represented by
/// its size and a fingerprint only, so two rows can be compared for equality
/// and nothing else. Adding the text itself here would leak the transcript into
/// screenshots and bug reports.
String _describeMessage(AgentMessage message) {
  final parts = <String>[message.type.wireValue];
  void add(String label, Object? value) {
    final text = value is String ? value : value?.toString();
    if (text != null && text.isNotEmpty) parts.add('$label=$text');
  }

  add('key', message.raw['key']);
  add('id', message.id);
  add('seq', message.seq);
  add('turn', message.raw['turnId']);
  final text = message.raw['text'];
  if (text is String) parts.add('text=${_textEvidence(text)}');
  return parts.join(' ');
}

/// Redacted evidence for the shared composer draft, for the same timeline.
///
/// A draft is not transcript content, but it is still a body — the user's
/// unsent words — and this surface ends up in screenshots and bug reports.
/// Size plus the fingerprint is what the draft lane actually needs read off it:
/// whether two clients hold the same revision, and whether a send cleared it.
/// An empty draft stays spelled out, because "cleared" is a different fact from
/// "short".
String _describeDraft(String text) =>
    text.isEmpty ? 'cleared' : _textEvidence(text);

/// Size and fingerprint of a text body, never the body.
///
/// The size is in UTF-16 code units because that is what `String.length`
/// counts and what the fingerprint below walks; calling it bytes would be wrong
/// for anything outside the BMP.
String _textEvidence(String text) =>
    '${text.length}cu/${_textFingerprint(text)}';

/// Short non-reversible fingerprint of a text body (FNV-1a over code units).
///
/// A comparison aid, deliberately not a security primitive: it exists so the
/// Debug timeline can show that two rows carry the same body without carrying
/// it. Local to this file so no caller can mistake it for content.
String _textFingerprint(String text) {
  var hash = 0x811c9dc5;
  for (final unit in text.codeUnits) {
    hash = ((hash ^ unit) * 0x01000193) & 0xffffffff;
  }
  return hash.toRadixString(16).padLeft(8, '0');
}

String _historicalResolutionLabel(List<AgentMessage> messages) {
  final resolutions = messages.where(
    (message) =>
        message.type == AgentMessageType.permissionResolved ||
        message.type == AgentMessageType.questionResolved,
  );
  if (resolutions.isEmpty) return '';
  final labels = resolutions
      .map((message) => message.type.wireValue)
      .join(', ');
  return ' ($labels)';
}

String _countLabel(int count, String noun) {
  final suffix = count == 1 ? '' : 's';
  return '$count $noun$suffix';
}
