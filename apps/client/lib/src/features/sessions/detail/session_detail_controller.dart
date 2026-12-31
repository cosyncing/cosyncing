// Facade forwarding methods preserve the existing documented controller API.
// ignore_for_file: public_member_api_docs

import 'dart:async';
import 'dart:developer' as developer;

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/errors/user_facing_error.dart';
import 'package:cosyncing_client/src/features/connection/data/broker_identity_store.dart';
import 'package:cosyncing_client/src/features/connection/provider/broker_route_providers.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/archive/conversation_archive.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_artifact_descriptor.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_artifact_file_service.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_artifact_transfer.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_artifact_transfer_worker.dart';
import 'package:cosyncing_client/src/features/sessions/attachments/session_attachment_picker.dart';
import 'package:cosyncing_client/src/features/sessions/attachments/session_staged_attachment_drafts.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_cache.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_control_view.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_bootstrap_state.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_connection.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_drive_intent_store.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_local_maintenance.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_visibility_metadata.dart';
import 'package:cosyncing_client/src/features/sessions/requests/session_command_args_codec.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_status_registry.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/session_draft_store.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/session_outbox.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/session_transcript_display.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/session_transcript_store.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/tool_display_mode.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/created_session_attach_intents.dart';
import 'package:cosyncing_client/src/features/settings/controller/tool_visibility_controller.dart';
import 'package:cosyncing_client/src/platform/clock/app_clock.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

part '../artifacts/session_detail_artifact_coordinator.dart';
part '../requests/session_detail_request_coordinator.dart';
part '../transcript/session_detail_draft_coordinator.dart';
part '../transcript/session_detail_hidden_row_restore.dart';
part '../transcript/session_detail_history_navigation_coordinator.dart';
part '../transcript/session_detail_messaging_coordinator.dart';
part '../transcript/session_detail_prompt_navigation.dart';
part '../transcript/session_detail_tool_slot_recovery.dart';
part '../transcript/session_detail_transcript_persistence.dart';
part 'session_detail_bootstrap.dart';
part 'session_detail_provider.dart';
part 'session_detail_session_action_coordinator.dart';
part 'session_detail_state_helpers.dart';

/// How long an explicit takeover waits for the broker's authoritative answer
/// before it is declared unconfirmed. Overridden in tests so timeout proofs
/// stay fast and deterministic.
final sessionTakeoverConfirmTimeoutProvider = Provider<Duration>(
  (ref) => const Duration(seconds: 10),
);

/// Authority allowed during a Session Detail attach.
enum SessionDetailAttachIntent {
  /// Establish live synchronization only; never restore or acquire Drive.
  backgroundObserve,

  /// Selected-page attach, including locally authorized Drive restoration.
  interactive,
}

final class _InteractiveAttachRequest {
  const _InteractiveAttachRequest({
    this.mode,
    this.reason,
    this.readOnly = false,
  });

  final String? mode;
  final String? reason;

  /// Ask the broker to enforce a read-only socket. Set when the roster row's
  /// attach mode is one this client's contract revision does not know, so
  /// omitting [mode] is not a strong enough answer on its own.
  final bool readOnly;
}

SessionInfo _admitSessionOwnerProjection(
  SessionInfo? previous,
  SessionInfo incoming,
) {
  final held = previous?.sessionOwner;
  final next = incoming.sessionOwner;
  if (held == null) return incoming;
  if (next != null &&
      (held.revision.epoch != next.revision.epoch ||
          next.revision.seq >= held.revision.seq)) {
    return incoming;
  }
  return SessionInfo.fromJson({
    ...incoming.toJson(),
    'sessionOwner': held.toJson(),
  });
}

bool _joinMatchesOwner(
  SessionJoinExistingAction? action,
  SessionOwnerProjection? owner,
) =>
    action != null &&
    owner != null &&
    action.ownerRevision.epoch == owner.revision.epoch &&
    action.ownerRevision.seq == owner.revision.seq;

/// The roster's tool id for Claude, spelled once for the one place the client
/// has to know it. See [SessionDetailController._rowOffersLiveAttach].
const _claudeToolId = 'claude';

/// Local bookkeeping value of a pending Drive request made on the broker's
/// `restoreDrive` offer. It travels as `app-restore` on the wire; the separate
/// value only keeps its success from writing local provenance.
const _offeredDriveRestore = 'offered-app-restore';

/// Controller for one live session detail shell.
///
/// Owns the [SessionDetailConnection] lifecycle and exposes only typed
/// app state to screens.
///
/// References:
/// - `docs/protocol/contract-sync.md`
class SessionDetailController
    extends AutoDisposeFamilyNotifier<SessionDetailState, SessionDetailKey> {
  SessionDetailConnection? _connection;
  RosterSource? _routeInterestSource;
  void Function()? _releaseRouteInterest;

  void _retainRouteInterest() {
    final profile = ref.read(activeBrokerProfileProvider);
    final source = RosterSource.of(profile);
    if (source == _routeInterestSource) return;
    _releaseRouteInterest?.call();
    _releaseRouteInterest = null;
    _routeInterestSource = source;
    if (profile?.incarnationId == null) return;
    unawaited(
      ref
          .read(brokerRouteCoordinatorProvider)
          .retainSession(profile!)
          .then(
            (release) {
              if (_disposed || _routeInterestSource != source) {
                release();
              } else {
                _releaseRouteInterest = release;
              }
            },
            onError: (Object _, StackTrace _) {
              // The attach path reports the same retired/unavailable source.
            },
          ),
    );
  }

  StreamSubscription<SessionDetailConnectionStatus>? _stateSub;
  StreamSubscription<WireEvent>? _eventSub;
  var _clientMessageCounter = 0;
  var _attachmentCounter = 0;
  var _replayingOutbox = false;
  String? _attachmentPromptClientMessageId;
  Completer<bool>? _attachmentPromptResult;

  /// Broker whose staged files this controller holds; null until adopted.
  String? _stagedAttachmentScope;
  StagedAttachmentDraft _rememberedAttachments = (
    attachments: const [],
    clientMessageId: null,
  );

  /// The drive-attach reason of the in-flight/last drive request (`create`,
  /// `app-restore`, `lease-restore`, `join-existing`, or `takeover`, or
  /// [_offeredDriveRestore]); null when no Drive was requested. Settled by the
  /// broker's arbitration answer.
  String? _requestedDriveReason;
  bool _liveAttachArmed = false;
  String? _lastJoinExistingRevision;

  /// Owner revision whose broker `restoreDrive` offer this socket already
  /// acted on, so a refused restore is not retried against the same state.
  String? _lastRestoreDriveRevision;
  Completer<bool>? _takeoverResult;
  Completer<bool>? _handoffResult;
  String? _handoffClientMessageId;

  /// The exact broker — (profile, endpoint) — this connection was established
  /// against, and the ONE provenance this controller holds.
  ///
  /// A profile id alone is not the identity of a broker: editing a profile's
  /// endpoint keeps the id and changes the machine. Deriving or comparing by id
  /// therefore attributed the OLD endpoint's frames to the NEW one, reused the
  /// old machine's in-flight attach, and let its content stay on screen. Every
  /// admission, async guard, and publish in this controller compares THIS
  /// value; nothing re-derives a source when a frame lands (R0b).
  RosterSource? _connectionSource;

  /// [RosterSource.storageKey] of [_connectionSource] — the value every
  /// broker-bound local store call in this controller is scoped by.
  ///
  /// Broker-bound rows (transcript cache, drafts, Drive provenance, outbox,
  /// negotiated hello) record what ONE broker said or what the app may do to
  /// one. Keying them by profile id let an endpoint edit carry the previous
  /// machine's content and authority into the new one; keying by the full
  /// source makes every such row unreadable — fail closed — the moment the
  /// profile points elsewhere.
  String? get _brokerScopeKey => _connectionSource?.storageKey;
  String? _transcriptScopeKey;
  Timer? _commandProgressTimer;
  String? _historyPageRequestId;
  String? _historyPageCursorInFlight;
  int? _historyPageLimitInFlight;
  // Contract revision 28 (see session_detail_history_navigation_coordinator):
  // the page in flight may be a newer one, into the gap ending at its `until`.
  bool _historyPageNewer = false;
  String? _historyPageUntilInFlight;
  bool _newerHistoryOffered = false;
  bool _newerPagingRefused = false;
  bool _lastHistoryPageAwaitsReader = false;
  bool _savedHistoryLoading = false;
  bool _savedHistoryMissing = false;
  int _historySlotWaiters = 0;
  // Every refresh still answerable on this socket, with the cursor it was
  // asked from: never more than one per cursor, and settled once a frame
  // moves the window off that cursor.
  final Map<String, String> _historyRefreshRequests = {};
  final Map<String, ({String cursor, int attempts})> _toolSlotReloads = {};
  final Set<String> _toolSlotsChecked = {};
  ({String id, String callId})? _toolSlotInFlight;
  Timer? _toolSlotTimer;
  // The page asked for to replace the reader's page of shells (see
  // [setHistoryReportView]), while it is asked for (with the request's id) or
  // waits to be asked again.
  ({String? id, String cursor, int limit, int attempts})? _hiddenRowRefresh;
  Timer? _hiddenRowRefreshTimer;
  _PromptNavigation? _promptNavigation;
  Completer<void>? _promptSlotChanged;
  Completer<WireEvent?>? _promptPageReply;
  bool _promptNavigationUnsupported = false;
  final Set<String> _promptStartCursors = {};
  final Set<String> _promptFailedCursors = {};
  // When each of those stops holding back the next refresh from its cursor,
  // and those that no longer do (still answerable: the transport still takes
  // their answers).
  final Map<String, Timer> _historyRefreshTimeouts = {};
  final Set<String> _historyRefreshesOverdue = {};
  // A turn ended while a refresh from the window's cursor was unanswered.
  bool _historyRefreshTurnEndQueued = false;
  bool _historyRefreshDisabled = false;
  String? _historyRefreshBlockedCursor;
  ({int rows, int bytes})? _historyRefreshBackoff;
  bool _awaitingReconnectFrame = false;
  // A reattach because the broker no longer had the window's reconnect
  // cursor: whether this attach may still make one, whether one is on its
  // way (its attach may not make another), and while the next must wait.
  bool _historyCursorRecoveryUsed = false;
  bool _historyCursorRecoveryPending = false;
  Timer? _historyCursorRecoveryCooldown;
  String? _historyViewportAnchorKey;
  String? _interruptClientMessageId;
  var _interruptTurnGeneration = 0;
  Timer? _historyPageTimeout;
  Timer? _initialHistoryTimeout;
  int? _initialSessionObservedAttempt;
  DateTime? _initialSessionObservedAt;
  var _bootstrapAttempt = 0;
  var _retryEventSequence = 0;
  var _disposed = false;
  Completer<void>? _bootstrapActionAbort;
  Future<void> _attachQueue = Future<void>.value();
  Future<void>? _attachInFlight;
  RosterSource? _attachInFlightSource;
  SessionDetailAttachIntent? _attachInFlightIntent;
  SessionDetailAttachIntent? _establishedAttachIntent;
  final Set<_TransportAttachCancellation> _transportAttachCancellations = {};
  late SessionCacheWriteFence _cacheWriteFence;
  _PendingTranscript? _pendingTranscript;
  Timer? _transcriptSaveTimer;
  final List<_PendingAttachTicket> _pendingTranscriptTickets =
      <_PendingAttachTicket>[];
  var _transcriptCommitInFlight = false;

  // ── DR1 durable draft state ──────────────────────────────────────────────
  /// Cached device-local draft row for [_loadedDraftScopeKey].
  SessionLocalDraft? _localDraft;

  /// Profile the cached draft row belongs to; null until first load.
  String? _loadedDraftScopeKey;

  /// One exact-session Drift watch while this controller is mounted.
  ///
  /// It is replaced on a source switch and canceled on auto-dispose; closed
  /// sessions retain no controller or database subscription.
  StreamSubscription<SessionLocalDraft?>? _localDraftSubscription;
  String? _observedDraftScopeKey;

  /// Recently accepted row versions written by this controller.
  ///
  /// Drift may deliver an earlier write after a later controller mutation has
  /// already replaced the cache (notably bind-then-delete during Send). These
  /// versions let the observer discard that delayed self-echo instead of
  /// preserving it as another window's competing text.
  final Set<int> _ownedDraftMutationVersions = <int>{};

  /// Accepted deletes whose null Drift emission has not been consumed yet.
  var _ownedDraftDeletesAwaitingObservation = 0;

  /// What the composer shows, kept current by the mounted page: typing arrives
  /// through [stageLocalDraft], content the page puts there itself through
  /// [noteComposerText]. Null until a composer has reported anything.
  String? _stagedLocalDraftText;

  /// Whether [_stagedLocalDraftText] is typing that no durable write holds yet.
  ///
  /// Only such text may compete with another writer's value or be written by a
  /// caller that has no composer. Everything else the composer shows is a copy
  /// of a value stored earlier: writing that copy back would put an old draft,
  /// or a prompt that was already sent, in place of a newer one.
  var _stagedEditPending = false;

  /// Text surfaced without a durable row behind it, until a composer confirms
  /// it. A composer built later is offered it again.
  ({String text, int token})? _unbackedSurface;

  /// The versioned draft publish awaiting its broker acknowledgement, if any.
  /// Convergence is driven by that answer, never by the socket write.
  _PendingDraftPublish? _pendingDraftPublish;

  /// Fires when a publish goes unacknowledged, so the dirty row retries instead
  /// of waiting for another keystroke.
  Timer? _draftPublishAckTimer;

  /// Bounded retries spent on one unchanged unacknowledged value.
  var _draftPublishRetries = 0;

  /// Update tokens this device published recently, oldest first.
  ///
  /// A publish slot is released without un-sending its frame, so the broker can
  /// still echo it. This keeps such a late echo recognizable as our own rather
  /// than another device's draft.
  final _recentDraftPublishIds = <String>{};

  /// Monotone token for controller-decided composer content.
  var _draftSurfaceToken = 0;

  /// Surface tokens whose text was NON-EMPTY, bounded to the recent tail.
  ///
  /// Confirming a surface is what tells this controller the composer holds the
  /// session's content — but an empty surface confirms the opposite, and the
  /// page confirms it too, because empty already matches an empty composer.
  /// Only a token in here may grant the authority to clear a durable row.
  final _nonEmptySurfaceTokens = <int, int>{};

  /// Whether the local durable value was already surfaced this controller
  /// lifetime (hydration surfaces at most once per profile).
  var _draftHydrated = false;

  /// Monotone identity of the composer currently attached to this controller.
  ///
  /// The controller is resident (OS1) but composers are not: they are built
  /// and destroyed by routing. Authority that outlives the composer which
  /// earned it is authority the NEXT composer never had, so every mounting
  /// composer announces itself and takes a new generation.
  var _composerGeneration = 0;

  /// The composer generation that demonstrably held this session's draft
  /// content (DR1b): its user typed into it, or an offered surface was
  /// confirmed applied. An empty composer of any OTHER generation is an
  /// unhydrated one, and clearing a non-empty durable row on its say-so
  /// destroys text nobody was ever shown.
  int? _composerHeldContentGeneration;

  /// Whether a composer announced itself during this attach, which decides how
  /// strongly connected hydration may claim the composer (DR1b).
  var _composerAnnouncedThisAttach = false;

  /// Guards the legacy (unversioned, unacknowledged) relay against re-entry.
  var _draftPublishInFlight = false;

  /// Set while a send is capturing and binding the draft it carries, so no new
  /// publish can move the shared record under a token the prompt cannot report.
  var _draftHandoffInFlight = false;

  /// Bumped whenever the cached draft row stops belonging to the controller's
  /// current profile, so an in-flight mutation that resolves afterwards cannot
  /// reinstall a row from the profile that was switched away from.
  var _draftCacheGeneration = 0;

  /// Tail of the serialized draft-mutation chain.
  ///
  /// Every read-modify-write of the durable draft row runs through it, because
  /// the cached row is only replaced once its database write completes: two
  /// overlapping mutations would otherwise both read the pre-write row and the
  /// later write would silently discard the earlier one.
  Future<void> _draftMutations = Future<void>.value();

  /// A recovered-prompt removal deferred until the page confirms it applied
  /// the surface carrying the text — identified by that exact surface token.
  ///
  /// The failed outbox row is the ONLY durable copy of an oversized prompt,
  /// and the page applies surfaces in a post-frame callback: deleting the row
  /// when the surface is merely emitted races an unmount or crash into losing
  /// the text before the composer ever showed it.
  ({int token, String clientMessageId})? _pendingRecoveredPromptRemoval;

  /// Last local edit time for the live-typing race guard (never used for
  /// cross-device ordering — that is what broker revisions are for).
  DateTime? _lastLocalDraftEditAt;

  /// Broker contract revision captured from the hello frame (the compacted
  /// event log can drop hello in long sessions, so capability must not be
  /// re-derived from the projection).
  int? _brokerContractRevision;

  @override
  SessionDetailState build(SessionDetailKey arg) {
    final stagedDrafts = ref.read(sessionStagedAttachmentDraftsProvider);
    listenSelf((_, next) => _rememberStagedAttachments(stagedDrafts, next));
    ref.listen(brokerRouteRevisionProvider, (previous, next) {
      final profile = ref.read(activeBrokerProfileProvider);
      if (profile == null ||
          (previous?[profile.id] ?? 0) == (next[profile.id] ?? 0)) {
        return;
      }
      if (_connectionSource == RosterSource.ofProfile(profile)) {
        unawaited(rebindBrokerClient(routeHandoff: true));
      }
    });
    final visibilityKey = ref.read(toolVisibilityKeyProvider(arg));
    bool hidden(AsyncValue<ToolVisibilityPreferences> value) {
      final preferences = value.valueOrNull;
      return preferences == null ||
          (preferences.overrides[visibilityKey] ?? preferences.hideByDefault);
    }

    historyReportView = hidden(ref.read(toolVisibilityControllerProvider));
    ref.listen(toolVisibilityControllerProvider, (previous, next) {
      final hide = hidden(next);
      if (historyReportView != hide) setHistoryReportView(reportView: hide);
    });
    _cacheWriteFence = ref.read(sessionCacheWriteFenceProvider);
    ref.onDispose(() {
      _cancelPromptNavigation();
      _disposed = true;
      // Late work of this controller (a send whose result ends below) can read
      // the provider once more, and Riverpod then rebuilds this same notifier
      // with an empty state. That state must not erase the files kept for the
      // next controller.
      _releaseStagedAttachments();
      _releaseRouteInterest?.call();
      _releaseRouteInterest = null;
      _flushTranscriptPersistence(retiring: true);
      final transportCancellations = _requestTransportAttachCancellation();
      _abortBootstrapActionRefresh();
      _commandProgressTimer?.cancel();
      _historyPageTimeout?.cancel();
      _toolSlotTimer?.cancel();
      _hiddenRowRefreshTimer?.cancel();
      for (final timer in _historyRefreshTimeouts.values) {
        timer.cancel();
      }
      _historyCursorRecoveryCooldown?.cancel();
      _initialHistoryTimeout?.cancel();
      _draftPublishAckTimer?.cancel();
      if (!(_attachmentPromptResult?.isCompleted ?? true)) {
        _attachmentPromptResult?.complete(false);
      }
      unawaited(_localDraftSubscription?.cancel());
      _completeTakeover(false);
      _completeHandoff(false);
      unawaited(_stateSub?.cancel());
      unawaited(_eventSub?.cancel());
      final connection = _connection;
      if (connection != null) {
        unawaited(
          connection.dispose().whenComplete(
            () => _completeTransportAttachCancellation(transportCancellations),
          ),
        );
      } else {
        _completeTransportAttachCancellation(transportCancellations);
      }
    });

    return SessionDetailState(tool: arg.tool, sessionId: arg.sessionId);
  }

  /// Attaches to the session stream, creating the connection if needed.
  ///
  /// Admission is keyed on the requested broker — (profile, endpoint) — so an
  /// endpoint edit that keeps the profile id starts a NEW attach instead of
  /// being coalesced onto the one still connecting to the retired machine.
  Future<void> attach({
    SessionDetailAttachIntent intent = SessionDetailAttachIntent.interactive,
    bool force = false,
  }) {
    _retainRouteInterest();
    final requestedSource = RosterSource.of(
      ref.read(activeBrokerProfileProvider),
    );
    final establishedIntent = _establishedAttachIntent;
    final connection = _connection;
    if (!force &&
        requestedSource != null &&
        requestedSource == _connectionSource &&
        connection != null &&
        connection.state != SessionDetailConnectionStatus.closed &&
        establishedIntent != null &&
        establishedIntent.index >= intent.index &&
        !state.bootstrapState.hasFailed) {
      return Future<void>.value();
    }
    final inFlight = _attachInFlight;
    final inFlightIntent = _attachInFlightIntent;
    final supersedes =
        inFlight != null &&
        (_attachInFlightSource != requestedSource ||
            (inFlightIntent != null && inFlightIntent.index < intent.index));
    if (supersedes) {
      _abortBootstrapActionRefresh();
    }
    if (inFlight != null && !supersedes && !state.bootstrapState.hasFailed) {
      return inFlight;
    }
    // A cross-source attach SUPERSEDES the in-flight lane instead of queuing
    // behind it. The queue serializes retries against one broker; an endpoint
    // edit is a different broker, and its attach must never wait on a socket
    // to the retired machine that may simply never answer. Starting the new
    // body bumps the bootstrap attempt synchronously, so every step of the
    // superseded body retires at its next guard instead of finishing.
    final canPromoteObserve =
        !force &&
        intent == SessionDetailAttachIntent.interactive &&
        requestedSource != null &&
        requestedSource == _connectionSource &&
        connection != null &&
        connection.state != SessionDetailConnectionStatus.closed &&
        establishedIntent == SessionDetailAttachIntent.backgroundObserve &&
        !state.bootstrapState.hasFailed;
    final startOperation = canPromoteObserve
        ? () => _promoteObserveConnection(requestedSource, connection)
        : () => _attachOnce(intent);
    late final Future<void> operation;
    Future<void> operationBody() {
      final suspension = _transportSuspensionInFlight;
      if (suspension == null) return startOperation();
      return suspension.then<void>((_) {
        if (_disposed ||
            !identical(_attachInFlight, operation) ||
            requestedSource !=
                RosterSource.of(ref.read(activeBrokerProfileProvider))) {
          return Future<void>.value();
        }
        return startOperation();
      });
    }

    operation = supersedes
        ? operationBody()
        : _attachQueue.then<void>((_) {
            // Foreground or another broker can supersede this admission
            // before its queued body starts. A stale body must not become the
            // newest bootstrap attempt and replace that foreground attach.
            if (_disposed || !identical(_attachInFlight, operation)) {
              return Future<void>.value();
            }
            return operationBody();
          });
    _attachInFlight = operation;
    _attachInFlightSource = requestedSource;
    _attachInFlightIntent = intent;
    unawaited(
      operation.then<void>(
        (_) => _clearAttachInFlight(operation),
        onError: (Object _, StackTrace _) => _clearAttachInFlight(operation),
      ),
    );
    _attachQueue = operation.catchError((Object _) {});
    return operation;
  }

  /// Promotes a resident background Observe attach when one owns this lane.
  ///
  /// A generic interactive attach is intentionally not used by connection
  /// status listeners: an explicit handoff also reconnects in Observe, and
  /// must not be mistaken for supervisor bootstrap. Intent is checked here,
  /// beside the source-aware attach admission state that owns it.
  Future<void> promoteBackgroundObserveToInteractive() {
    if (_attachInFlightIntent != SessionDetailAttachIntent.backgroundObserve &&
        _establishedAttachIntent !=
            SessionDetailAttachIntent.backgroundObserve) {
      return Future<void>.value();
    }
    return attach();
  }

  /// Recreates this session's transport after the active profile's
  /// credential changes without changing the broker source or draft scope.
  ///
  /// A connection captures its endpoint resolver when it is created. Saving
  /// a first token (or replacing/revoking one) rebuilds [brokerClientProvider],
  /// but an already-mounted Session Detail otherwise keeps reconnecting with
  /// the resolver that preceded that credential mutation. Supersede that
  /// same-source attach and create a fresh connection from the current client.
  Future<void> rebindBrokerClient({
    SessionDetailAttachIntent? intent,
    bool routeHandoff = false,
  }) {
    final source = RosterSource.of(ref.read(activeBrokerProfileProvider));
    if (source == null || _disposed) return Future<void>.value();
    final previousConnection = _connection;
    final continuation =
        routeHandoff && previousConnection is SessionRouteContinuable
        ? (previousConnection! as SessionRouteContinuable).routeContinuation
        : null;
    final requestedIntent =
        intent ??
        _establishedAttachIntent ??
        _attachInFlightIntent ??
        SessionDetailAttachIntent.interactive;

    _abortBootstrapActionRefresh();
    _bootstrapAttempt++;
    _attachInFlight = null;
    _attachInFlightSource = null;
    _attachInFlightIntent = null;
    _attachQueue = Future<void>.value();

    late final Future<void> operation;
    operation = () async {
      await _transportSuspensionInFlight;
      if (_disposed || !identical(_attachInFlight, operation)) return;
      var unknownAction = false;
      if (routeHandoff) {
        // Commands have no safe reconciliation query. Preserve their durable
        // outcome as unknown rather than silently dispatching them again.
        final repository = ref.read(sessionOutboxRepositoryProvider);
        final pending = await repository.loadRetryableForSession(
          arg,
          brokerProfileId: source.storageKey,
        );
        for (final message in pending) {
          if (message.kind != SessionOutboxMessageKind.prompt &&
              message.attemptCount > 0) {
            await repository.markFailed(
              message.clientMessageId,
              'ROUTE_OUTCOME_UNKNOWN',
            );
            unknownAction = true;
          }
        }
        if (_disposed || !identical(_attachInFlight, operation)) return;
      }
      // Replacing a transport leaves the broker identity attached to its
      // in-flight mutations and rename results until the next source wins.
      await _resetConnectionForProfileSwitch(keepSource: true);
      if (_disposed ||
          !identical(_attachInFlight, operation) ||
          RosterSource.of(ref.read(activeBrokerProfileProvider)) != source) {
        return;
      }
      await _attachOnce(requestedIntent, routeContinuation: continuation);
      if (unknownAction &&
          !_disposed &&
          identical(_attachInFlight, operation) &&
          RosterSource.of(ref.read(activeBrokerProfileProvider)) == source) {
        state = state.copyWith(
          error: const LocalizedFailure(
            lead: FailureLead.routeOutcomeUnknown,
            detail: 'ROUTE_OUTCOME_UNKNOWN',
          ),
        );
      }
    }();
    _attachInFlight = operation;
    _attachInFlightSource = source;
    _attachInFlightIntent = requestedIntent;
    unawaited(
      operation.then<void>(
        (_) => _clearAttachInFlight(operation),
        onError: (Object _, StackTrace _) => _clearAttachInFlight(operation),
      ),
    );
    _attachQueue = operation.catchError((Object _) {});
    return operation;
  }

  void _clearAttachInFlight(Future<void> operation) {
    if (!identical(_attachInFlight, operation)) return;
    _attachInFlight = null;
    _attachInFlightSource = null;
    _attachInFlightIntent = null;
  }

  Future<void>? _transportSuspensionInFlight;

  /// Stops background transport work without evicting bounded controller state.
  ///
  /// Browser lifecycle suspension uses this instead of releasing the provider
  /// lease. H1 pages, the semantic anchor, status, tool/question projection,
  /// and the window-local viewport record therefore remain resident while the
  /// socket and reconnect machinery are fully stopped.
  Future<void> suspendTransport() {
    final inFlight = _transportSuspensionInFlight;
    if (inFlight != null) return inFlight;
    late final Future<void> operation;
    operation = _suspendTransportBody().whenComplete(() {
      if (identical(_transportSuspensionInFlight, operation)) {
        _transportSuspensionInFlight = null;
      }
    });
    _transportSuspensionInFlight = operation;
    return operation;
  }

  Future<void> _suspendTransportBody() async {
    _flushTranscriptPersistence();
    final cancellations = _requestTransportAttachCancellation();
    _cancelInitialHistoryTimeout();
    _abortBootstrapActionRefresh();
    _bootstrapAttempt++;
    // Suspension retires queued admissions as well as active socket work. A
    // body that has not started must not reopen live transport after close.
    _attachInFlight = null;
    _attachInFlightSource = null;
    _attachInFlightIntent = null;
    _attachQueue = Future<void>.value();
    _clearHistoryPageTracking();
    _clearHistoryRefreshTracking();
    _requestedDriveReason = null;
    _liveAttachArmed = false;
    _establishedAttachIntent = null;
    _lastJoinExistingRevision = null;
    _lastRestoreDriveRevision = null;

    final previousStateSub = _stateSub;
    final previousEventSub = _eventSub;
    _stateSub = null;
    _eventSub = null;
    unawaited(previousStateSub?.cancel());
    unawaited(previousEventSub?.cancel());

    try {
      final connection = _connection;
      if (connection != null) {
        try {
          await connection.close();
        } on Object {
          // A failed graceful close cannot release the admission barrier. Fall
          // back to terminal disposal before declaring transport suspension.
          await connection.dispose();
          if (identical(_connection, connection)) _connection = null;
        }
      }
      if (!_disposed) {
        state = state.copyWith(
          connectionStatus: SessionDetailConnectionStatus.closed,
          bootstrapState: SessionDetailBootstrapState(
            hasCachedMessages:
                state.bootstrapState.hasCachedMessages ||
                state.messageEvents.isNotEmpty,
          ),
          historyPageLoading: false,
          driveRestorePhase: SessionDriveRestorePhase.idle,
          clearTransientRetryStatus: true,
        );
      }
    } finally {
      // Admission is released only after close has returned. A supervisor can
      // never replace a merely retired counter with two fresh cold attaches
      // while the retired socket attempt is still being cancelled.
      _completeTransportAttachCancellation(cancellations);
    }
  }

  Set<_TransportAttachCancellation> _requestTransportAttachCancellation() {
    final cancellations = Set<_TransportAttachCancellation>.of(
      _transportAttachCancellations,
    );
    for (final cancellation in cancellations) {
      cancellation.request();
    }
    return cancellations;
  }

  void _completeTransportAttachCancellation(
    Set<_TransportAttachCancellation> cancellations,
  ) {
    for (final cancellation in cancellations) {
      cancellation.complete();
    }
  }

  Future<void> _promoteObserveConnection(
    RosterSource source,
    SessionDetailConnection connection,
  ) async {
    final request = await _interactiveAttachRequest(source);
    if (_disposed ||
        _connectionSource != source ||
        !identical(_connection, connection)) {
      return;
    }
    // Re-read here, not only when the request was built: `request` was decided
    // before an async drive-restore lookup, and a roster refresh during it can
    // turn a readable row unreadable. Nothing awaits between this and either
    // dispatch below.
    final readOnly = request.readOnly || _rosterAttachModeUnreadable;
    if (readOnly || request.mode == null) {
      // A read-only declaration is the one exception to the shortcut below: it
      // has to REACH the broker, and the broker only reads it at attach. This
      // re-attach requests no authority — it renounces it — so it is safe to
      // make unconditionally here.
      if (readOnly) {
        connection.requireReadOnly();
        await connection.reattach(readOnly: true);
        if (_disposed ||
            _connectionSource != source ||
            !identical(_connection, connection)) {
          return;
        }
      }
      // Visibility alone grants interaction with the already-open Observe
      // stream. It does not change broker authority and therefore needs no
      // socket reset, history bootstrap, or replay.
      _establishedAttachIntent = SessionDetailAttachIntent.interactive;
      // A read-only socket never auto-joins an existing driver. The broker no
      // longer publishes that action to one, but a value observed before the
      // recheck can still be sitting in state, and joining is an authority
      // request the monotone latch guarantees cannot succeed.
      final joinExisting = readOnly ? null : state.joinExisting;
      if (joinExisting != null) {
        await _joinExistingDriver(joinExisting);
        return;
      }
      // Same for an offer to restore Drive that a resident background attach
      // received while nobody was looking: acting on it is a foreground job.
      final restoreDrive = readOnly ? null : state.restoreDrive;
      if (restoreDrive != null) {
        await _restoreOfferedDrive(restoreDrive);
      }
      return;
    }

    _requestedDriveReason = request.reason;
    _liveAttachArmed = request.mode == 'live';
    state = state.copyWith(
      driveRestorePhase: request.reason == null
          ? state.driveRestorePhase
          : SessionDriveRestorePhase.restoring,
      clearDriveRestoreConflict: request.reason != null,
      clearError: true,
    );
    try {
      await _retireRetryableOutboxForControlChange();
      if (_disposed ||
          _connectionSource != source ||
          !identical(_connection, connection)) {
        return;
      }
      // Retirement is an await too, so the row can turn unreadable INSIDE it —
      // the earlier recheck is not the last word. This one is: nothing awaits
      // between here and the dispatch below.
      if (_rosterAttachModeUnreadable) {
        _requestedDriveReason = null;
        _liveAttachArmed = false;
        connection.requireReadOnly();
        state = state.copyWith(
          driveRestorePhase: SessionDriveRestorePhase.idle,
          connectionStatus: connection.state,
        );
        await connection.reattach(readOnly: true);
        if (_disposed ||
            _connectionSource != source ||
            !identical(_connection, connection)) {
          return;
        }
        _establishedAttachIntent = SessionDetailAttachIntent.interactive;
        state = state.copyWith(connectionStatus: connection.state);
        return;
      }
      await connection.reattach(mode: request.mode, reason: request.reason);
      if (_disposed ||
          _connectionSource != source ||
          !identical(_connection, connection)) {
        return;
      }
      _establishedAttachIntent = SessionDetailAttachIntent.interactive;
      state = state.copyWith(connectionStatus: connection.state);
    } on Object catch (error) {
      if (_connectionSource != source || !identical(_connection, connection)) {
        return;
      }
      _requestedDriveReason = null;
      _liveAttachArmed = false;
      connection.disarmDriveAuthority();
      state = state.copyWith(
        connectionStatus: connection.state,
        driveRestorePhase: SessionDriveRestorePhase.idle,
        error: LocalizedFailure.from(error, lead: FailureLead.restoreControl),
      );
    }
  }

  /// Whether the broker's current row for this session carries an attach mode
  /// this contract revision cannot interpret.
  ///
  /// Read on EVERY attach path, including background ones, because the answer
  /// is about the session rather than about what this attach wanted.
  bool get _rosterAttachModeUnreadable {
    for (final session in ref.read(rosterSessionsProvider)) {
      if (session.tool != arg.tool || session.id != arg.sessionId) continue;
      return session.attachMode == AttachMode.unknown;
    }
    return false;
  }

  Future<_InteractiveAttachRequest> _interactiveAttachRequest(
    RosterSource source,
  ) async {
    // DOMINANT, and therefore first. A create instruction and a drive restore
    // are both requests for authority; an unreadable attach mode is the
    // statement that this client cannot judge what authority means here, so it
    // outranks both — otherwise the two paths that carry the MOST authority
    // would be the two that skip the check.
    //
    // The pending create instruction is deliberately left unconsumed: it is a
    // one-shot the broker issued, and declining to act on it now is not the
    // same as spending it. If the row later becomes readable, it still applies.
    if (_rosterAttachModeUnreadable) {
      return const _InteractiveAttachRequest(readOnly: true);
    }

    final createdMode = ref
        .read(createdSessionAttachIntentsProvider)
        .takeMode(source.storageKey, arg);
    if (createdMode != null) {
      return _InteractiveAttachRequest(
        mode: createdMode,
        reason: createdMode == 'resume' ? kDriveAttachReasonCreate : null,
      );
    }

    final driveRestore = await _driveRestoreRequest(source.storageKey);
    if (driveRestore != null) {
      return driveRestore;
    }

    // A fresh roster row is the broker's current per-session attach
    // instruction. Only the foreground path reads it; resident/background
    // attaches stay bare Observe. Cached identity rows never enter this
    // provider, so stale local state cannot mint mutation authority.
    for (final session in ref.read(rosterSessionsProvider)) {
      if (session.tool == arg.tool &&
          session.id == arg.sessionId &&
          _rowOffersLiveAttach(session)) {
        return const _InteractiveAttachRequest(mode: 'live');
      }
    }
    return const _InteractiveAttachRequest();
  }

  /// Whether this roster row says an app may attach as a live co-writer now.
  ///
  /// `attachMode: live` is the broker's instruction, and for every engine that
  /// is the whole answer.
  ///
  /// The second test is a Claude-only repair, and the engine limit is the
  /// point of it. A row describes a session through whichever connection the
  /// broker is holding, and `SessionInfo` carries ONE attach mode, so a
  /// read-only attach to a mod-synced Claude session rewrites that one field to
  /// `observe` while leaving the sharing itself alone. `control.terminalSync`
  /// is the field that says whether an app may write, and `answer-only` (the
  /// hooks overlay) is excluded: a session that takes answers but no prompts
  /// has nothing for a live attach to do.
  ///
  /// Reading it for Codex or OpenCode was a regression, not a repair. Those
  /// engines drive the mode field themselves and do not have the
  /// one-attach-mode defect, so a row they deliberately did not advertise as
  /// `live` -- a drive held elsewhere, a serve shared read-only -- was still
  /// being attached with write authority, the opposite of what the row said.
  bool _rowOffersLiveAttach(SessionInfo session) {
    if (session.attachMode == AttachMode.live) return true;
    if (session.tool != _claudeToolId) return false;
    final sync = session.control?.terminalSync;
    if (sync == null) return false;
    return sync.supported && sync.active && sync.input != 'answer-only';
  }

  Future<void> _joinExistingDriver(SessionJoinExistingAction action) async {
    final intent = _attachInFlightIntent ?? _establishedAttachIntent;
    final connection = _connection;
    final revision = action.ownerRevision;
    final revisionKey = '${revision.epoch}:${revision.seq}';
    if (_disposed ||
        intent != SessionDetailAttachIntent.interactive ||
        connection == null ||
        state.connectionStatus != SessionDetailConnectionStatus.connected ||
        state.compatibilityReadOnly ||
        (state.connectionAuthority?.canMutate ?? false) ||
        _lastJoinExistingRevision == revisionKey) {
      return;
    }
    _lastJoinExistingRevision = revisionKey;
    _requestedDriveReason = kDriveAttachReasonJoinExisting;
    state = state.copyWith(
      driveRestorePhase: SessionDriveRestorePhase.restoring,
      clearDriveRestoreConflict: true,
      clearError: true,
    );
    try {
      // Retryable mutations were authored under an earlier socket/owner
      // generation. They carry no owner revision, so replaying them after a
      // join could send an old prompt into another client's current driver.
      await _retireRetryableOutboxForControlChange();
      if (_disposed ||
          !identical(_connection, connection) ||
          (_attachInFlightIntent ?? _establishedAttachIntent) !=
              SessionDetailAttachIntent.interactive) {
        return;
      }
      await connection.reattach(
        mode: 'resume',
        reason: kDriveAttachReasonJoinExisting,
        ownerRevision: revision,
      );
      if (_disposed || !identical(_connection, connection)) return;
      state = state.copyWith(connectionStatus: connection.state);
    } on Object catch (error) {
      if (!identical(_connection, connection)) return;
      _requestedDriveReason = null;
      connection.disarmDriveAuthority();
      state = state.copyWith(
        connectionStatus: connection.state,
        driveRestorePhase: SessionDriveRestorePhase.idle,
        error: LocalizedFailure.from(error, lead: FailureLead.restoreControl),
      );
    }
  }

  /// Reopens Drive on the broker's `restoreDrive` offer: an app-created
  /// session that nobody is driving.
  ///
  /// The app-created record lives on the broker, so this is how a device that
  /// did not create the session drives it without waiting for the device that
  /// did. It acts only where this device holds no local record at all: an
  /// app-created preference or takeover lease already restored through
  /// [_interactiveAttachRequest], and the `declined` marker an explicit
  /// Detach, Handoff or End leaves keeps Stop driving meaning stop here. Once
  /// per owner revision, so a refused restore is not retried against the same
  /// owner state. Success records no local provenance either, for the same
  /// reason a join records none: the broker stays the authority.
  Future<void> _restoreOfferedDrive(SessionRestoreDriveAction action) async {
    final connection = _connection;
    final owner = state.sessionInfo?.sessionOwner;
    final brokerScope = _brokerScopeKey;
    bool stillEligible() =>
        !_disposed &&
        identical(_connection, connection) &&
        (_attachInFlightIntent ?? _establishedAttachIntent) ==
            SessionDetailAttachIntent.interactive &&
        state.connectionStatus == SessionDetailConnectionStatus.connected &&
        !state.compatibilityReadOnly &&
        !(state.connectionAuthority?.canMutate ?? false) &&
        _requestedDriveReason == null;
    if (connection == null ||
        owner == null ||
        brokerScope == null ||
        action.reason != kDriveAttachReasonAppRestore ||
        !stillEligible()) {
      return;
    }
    final revisionKey = '${owner.revision.epoch}:${owner.revision.seq}';
    if (_lastRestoreDriveRevision == revisionKey) return;
    try {
      final provenance = await ref
          .read(sessionDriveIntentStoreProvider)
          .read(
            brokerProfileId: brokerScope,
            tool: arg.tool,
            sessionId: arg.sessionId,
          );
      if (provenance != null) {
        _lastRestoreDriveRevision = revisionKey;
        return;
      }
    } on Object {
      // Unreadable storage cannot prove this device never declined, and the
      // manual Take over stays available, so the offer fails closed.
      return;
    }
    // Rechecked after the lookup, and only then is the revision spent: a
    // moment of ineligibility (a socket still settling) must not use up the
    // offer, while a second frame for the same revision finds the pending
    // request below and stops here.
    if (!stillEligible() || _lastRestoreDriveRevision == revisionKey) return;
    _lastRestoreDriveRevision = revisionKey;
    _requestedDriveReason = _offeredDriveRestore;
    state = state.copyWith(
      driveRestorePhase: SessionDriveRestorePhase.restoring,
      clearDriveRestoreConflict: true,
      clearError: true,
    );
    try {
      // Retryable mutations were authored under an earlier socket/owner
      // generation, exactly as before a join.
      await _retireRetryableOutboxForControlChange();
      if (_disposed ||
          !identical(_connection, connection) ||
          (_attachInFlightIntent ?? _establishedAttachIntent) !=
              SessionDetailAttachIntent.interactive) {
        if (_requestedDriveReason == _offeredDriveRestore) {
          _requestedDriveReason = null;
          if (!_disposed) {
            state = state.copyWith(
              driveRestorePhase: SessionDriveRestorePhase.idle,
            );
          }
        }
        return;
      }
      await connection.reattach(
        mode: 'resume',
        reason: kDriveAttachReasonAppRestore,
      );
      if (_disposed || !identical(_connection, connection)) return;
      state = state.copyWith(connectionStatus: connection.state);
    } on Object catch (error) {
      if (!identical(_connection, connection)) return;
      _requestedDriveReason = null;
      connection.disarmDriveAuthority();
      state = state.copyWith(
        connectionStatus: connection.state,
        driveRestorePhase: SessionDriveRestorePhase.idle,
        error: LocalizedFailure.from(error, lead: FailureLead.restoreControl),
      );
    }
  }

  Future<void> _resetConnectionForProfileSwitch({
    bool keepSource = false,
  }) async {
    _flushTranscriptPersistence(retiring: true);
    if (!keepSource) _connectionSource = null;
    // Fields are taken and cleared BEFORE any await for the same reason as in
    // `_listen`: a superseding attach may interleave with a superseded body,
    // and this teardown must only ever touch what it captured.
    final previousStateSub = _stateSub;
    final previousEventSub = _eventSub;
    final previousConnection = _connection;
    _stateSub = null;
    _eventSub = null;
    _connection = null;
    _establishedAttachIntent = null;
    _lastJoinExistingRevision = null;
    _lastRestoreDriveRevision = null;
    // Cancels are fire-and-forget. Removing a broadcast listener takes effect
    // synchronously; the returned future is only the RETIRED subscription's
    // teardown ceremony, and nothing owned by the retired broker may delay
    // the superseding attach.
    unawaited(previousStateSub?.cancel());
    unawaited(previousEventSub?.cancel());
    _cancelInitialHistoryTimeout();
    _forgetNegotiatedContract();
    _clearHistoryPageTracking();
    _clearHistoryRefreshTracking();
    _requestedDriveReason = null;
    _liveAttachArmed = false;
    if (previousConnection != null) {
      // Fire-and-forget on purpose. This teardown belongs to the RETIRED
      // broker — often a machine that stopped answering — and a dead socket
      // can hold its dispose future open indefinitely. The subscriptions are
      // already cancelled, so nothing it still emits can land; the one thing
      // that must not happen is the NEW broker's attach waiting on it.
      unawaited(_disposeRetiredConnection(previousConnection));
    }
  }

  Future<void> _disposeRetiredConnection(
    SessionDetailConnection connection,
  ) async {
    try {
      await connection.dispose();
    } on Object {
      // A retired socket failing its own teardown changes nothing the new
      // broker sees.
    }
  }

  /// The restore reason authorized by local provenance, or `null`.
  ///
  /// Local facts only: the ownership decision itself moved into the broker's
  /// atomic reason-tagged attach, so reopening never fetches a roster or
  /// transcript to decide. An app-created preference authorizes `app-restore`
  /// at any later time; a terminal-takeover lease authorizes `lease-restore`
  /// only while fresh.
  Future<_InteractiveAttachRequest?> _driveRestoreRequest(
    String brokerProfileId,
  ) async {
    try {
      final provenance = await ref
          .read(sessionDriveIntentStoreProvider)
          .read(
            brokerProfileId: brokerProfileId,
            tool: arg.tool,
            sessionId: arg.sessionId,
          );
      return switch (provenance?.kind) {
        SessionDriveProvenanceKind.appCreated =>
          provenance!.restoreMode == SessionDriveRestoreMode.live
              ? const _InteractiveAttachRequest(mode: 'live')
              : const _InteractiveAttachRequest(
                  mode: 'resume',
                  reason: kDriveAttachReasonAppRestore,
                ),
        SessionDriveProvenanceKind.terminalTakeover =>
          const _InteractiveAttachRequest(
            mode: 'resume',
            reason: kDriveAttachReasonLeaseRestore,
          ),
        SessionDriveProvenanceKind.declined || null => null,
      };
    } on Object {
      // Storage is an optimization, never authority. Fail safe to a bare
      // attach when persistence is unavailable or unreadable; the record (if
      // any) is preserved for a later attach.
      return null;
    }
  }

  Future<void> _refreshAgentActions({
    required Future<List<AgentInfo>> Function() loadAgents,
    required int bootstrapAttempt,
    required RosterSource source,
    required Future<void> abort,
  }) async {
    try {
      final agents = await Future.any<List<AgentInfo>?>([
        loadAgents(),
        abort.then<List<AgentInfo>?>((_) => null),
      ]);
      if (agents == null) return;
      if (!_canApplyAgentActions(bootstrapAttempt, source)) return;
      for (final agent in agents) {
        if (agent.id == arg.tool) {
          state = state.copyWith(
            agentActions: SessionAgentActions.fromAgentInfo(agent),
            clearError: true,
          );
          return;
        }
      }
      state = state.copyWith(
        agentActions: _unavailableAgentActions(
          supportsObserve: state.agentActions?.supportsObserve,
        ),
      );
    } on Object {
      if (!_canApplyAgentActions(bootstrapAttempt, source)) return;
      state = state.copyWith(
        agentActions: _unavailableAgentActions(
          supportsObserve: state.agentActions?.supportsObserve,
        ),
      );
    }
  }

  bool _canApplyAgentActions(int attempt, RosterSource source) =>
      !_disposed &&
      _isCurrentBootstrapAttempt(attempt) &&
      RosterSource.of(ref.read(activeBrokerProfileProvider)) == source &&
      !state.bootstrapState.hasFailed;

  void _abortBootstrapActionRefresh({int? attempt}) {
    if (attempt != null && attempt != _bootstrapAttempt) return;
    final abort = _bootstrapActionAbort;
    if (abort != null && !abort.isCompleted) abort.complete();
  }

  /// Closes the live session stream.
  ///
  /// This is the explicit Detach/Stop-driving action, so it clears the
  /// session's Drive provenance (unlike route disposal or a dropped socket,
  /// which preserve it).
  Future<void> disconnect() async {
    _flushTranscriptPersistence();
    _stopBootstrapForManualDisconnect();
    _requestedDriveReason = null;
    _liveAttachArmed = false;
    _establishedAttachIntent = null;
    _lastJoinExistingRevision = null;
    _lastRestoreDriveRevision = null;
    await _clearDriveIntentBestEffort();
    final connection = _connection;
    if (connection == null) {
      state = state.copyWith(
        connectionStatus: SessionDetailConnectionStatus.closed,
        driveRestorePhase: SessionDriveRestorePhase.idle,
        clearDriveRestoreConflict: true,
        detachedByUser: true,
      );
      return;
    }

    await connection.close();
    state = state.copyWith(
      connectionStatus: SessionDetailConnectionStatus.closed,
      driveRestorePhase: SessionDriveRestorePhase.idle,
      clearDriveRestoreConflict: true,
      detachedByUser: true,
    );
  }

  /// Takes over the session from the terminal: re-attaches in `resume` (Drive)
  /// mode so the app becomes the mutating owner. A terminal mid-turn is refused
  /// broker-side (Claude, issue 15a); a terminal that writes later demotes the
  /// drive back to observe. The caller must show the confirm first. No-op when
  /// detached.
  Future<bool> takeOver() async {
    final connection = _connection;
    final control = SessionControlView.fromSessionDetailState(state);
    if (connection == null ||
        state.connectionStatus != SessionDetailConnectionStatus.connected) {
      state = state.copyWith(
        error: const LocalizedFailure.notice(FailureLead.takeOverDisconnected),
      );
      return false;
    }
    if (!control.canTakeOver) {
      state = state.copyWith(
        error: const LocalizedFailure.notice(FailureLead.controlChangedReview),
      );
      return false;
    }
    // The explicit user action supersedes any earlier restore-denial note;
    // this attempt's own outcome sets fresh conflict state if it fails too.
    state = state.copyWith(
      clearError: true,
      driveRestorePhase:
          state.driveRestorePhase == SessionDriveRestorePhase.conflict
          ? SessionDriveRestorePhase.idle
          : state.driveRestorePhase,
      clearDriveRestoreConflict: true,
    );
    try {
      await _retireRetryableOutboxForControlChange();
      _requestedDriveReason = kDriveAttachReasonTakeover;
      final result = Completer<bool>();
      _takeoverResult = result;
      // The broker declares which mode a takeover must use; Kimi's demoted
      // generation needs `live`, where `resume` would attach to nothing it
      // owns. `canTakeOver` above has already refused every mode that cannot
      // acquire authority, so this is the mode that decision was made under.
      await connection.reattach(
        mode: control.takeoverAttachMode,
        reason: kDriveAttachReasonTakeover,
      );
      if (connection.state != SessionDetailConnectionStatus.connected) {
        // A transient reconnect failure is not an explicit user exit; existing
        // provenance (if any) is preserved and no new lease is written. The
        // transport still holds the one-shot takeover request, and a later
        // automatic reconnect must not silently retry it.
        _requestedDriveReason = null;
        connection.disarmDriveAuthority();
        _completeTakeover(false);
        state = state.copyWith(
          error: const LocalizedFailure.notice(
            FailureLead.takeOverReconnectFailed,
          ),
        );
        return false;
      }
      return await result.future.timeout(
        ref.read(sessionTakeoverConfirmTimeoutProvider),
        onTimeout: () async {
          if (!identical(_takeoverResult, result)) {
            return false;
          }
          _takeoverResult = null;
          _requestedDriveReason = null;
          connection.disarmDriveAuthority();
          // Surface the unconfirmed takeover through the structured
          // conflict channel so the note is localizable and persists until
          // ownership is genuinely restored or a new action supersedes it.
          state = state.copyWith(
            driveRestorePhase: SessionDriveRestorePhase.conflict,
            driveRestoreConflict: const SessionDriveRestoreConflict(
              reason: kDriveAttachReasonTakeover,
              code: 'DRIVE_RESTORE_TIMEOUT',
              message: 'The server did not confirm the takeover in time.',
            ),
          );
          // Disarming alone only shapes the NEXT reconnect; the armed
          // resume socket outlives the timeout, and a slow adapter (Codex
          // resume can legitimately exceed the window) could still deliver a
          // late Driving grant after the user was told the takeover failed —
          // half-applied, because the settled intent would persist no lease.
          // Make the reported outcome definitive: replace the armed socket
          // with a bare Observe attach on the SAME session.
          if (!_disposed &&
              identical(_connection, connection) &&
              state.connectionStatus ==
                  SessionDetailConnectionStatus.connected) {
            try {
              await connection.reattach();
            } on Object {
              // Best-effort: the disarmed transport already guarantees no
              // later automatic reconnect can claim Drive.
            }
          }
          return false;
        },
      );
    } on Object catch (e) {
      _requestedDriveReason = null;
      connection.disarmDriveAuthority();
      _completeTakeover(false);
      state = state.copyWith(
        error: LocalizedFailure.from(e, lead: FailureLead.takeOverSession),
      );
      return false;
    }
  }

  /// Hands control back to the terminal when this is the sole foreground
  /// Drive client. The broker refuses while a peer still shares the owner;
  /// on success it migrates this socket to Observe and closes Resume before
  /// publishing confirmation.
  Future<bool> handoffToTerminal() async {
    final connection = _connection;
    final control = SessionControlView.fromSessionDetailState(state);
    if (connection == null ||
        state.connectionStatus != SessionDetailConnectionStatus.connected) {
      state = state.copyWith(
        error: const LocalizedFailure.notice(FailureLead.handBackDisconnected),
      );
      return false;
    }
    if (control.action != SessionControlAction.handoff) {
      state = state.copyWith(
        error: const LocalizedFailure.notice(FailureLead.controlChangedReview),
      );
      return false;
    }
    // Handing control back is an explicit exit from Drive: any pending
    // restore-denial note is moot from here on.
    state = state.copyWith(
      clearError: true,
      driveRestorePhase: SessionDriveRestorePhase.idle,
      clearDriveRestoreConflict: true,
    );
    try {
      await _retireRetryableOutboxForControlChange();
      _requestedDriveReason = null;
      final result = Completer<bool>();
      _handoffResult = result;
      final clientMessageId = _nextClientMessageId();
      _handoffClientMessageId = clientMessageId;
      await connection.sendHandoff(clientMessageId: clientMessageId);
      if (connection.state != SessionDetailConnectionStatus.connected) {
        _completeHandoff(false);
        state = state.copyWith(
          error: const LocalizedFailure.notice(
            FailureLead.handBackReconnectFailed,
          ),
        );
        return false;
      }
      final confirmed = await result.future.timeout(
        ref.read(sessionTakeoverConfirmTimeoutProvider),
        onTimeout: () {
          if (identical(_handoffResult, result)) {
            _handoffResult = null;
            _handoffClientMessageId = null;
          }
          return false;
        },
      );
      if (!confirmed) {
        state = state.copyWith(
          error: const LocalizedFailure.notice(FailureLead.handBackUnconfirmed),
        );
        return false;
      }
      // The WebSocket itself was migrated in place. Disarm its prior Resume
      // query state so a later transport drop reconnects to bare Observe
      // instead of silently recreating Drive after a successful handoff.
      connection.disarmDriveAuthority();
      await _clearDriveIntentBestEffort();
      _establishedAttachIntent = null;
      return true;
    } on Object catch (e) {
      _completeHandoff(false);
      state = state.copyWith(
        error: LocalizedFailure.from(e, lead: FailureLead.handBackControl),
      );
      return false;
    }
  }

  /// Settles the pending drive-attach request against the broker's
  /// authoritative session frame.
  ///
  /// A confirmed Driving frame persists/refreshes the matching provenance: a
  /// takeover starts (or slides) the bounded lease, an app-created path keeps
  /// its durable preference. A non-driving answer merely ends the attempt —
  /// it never erases provenance, because only explicit Handoff, Observe,
  /// Detach, or End may do that.
  Future<void> _syncDriveIntent(SessionInfo info) async {
    final requestedReason = _requestedDriveReason;
    if (requestedReason == null) {
      return;
    }
    final control = info.control;
    final driving =
        control != null &&
        control.drive.supported &&
        control.drive.state == DriveState.driving;
    _requestedDriveReason = null;
    if (state.driveRestorePhase == SessionDriveRestorePhase.restoring) {
      state = state.copyWith(driveRestorePhase: SessionDriveRestorePhase.idle);
    }
    if (!driving) {
      _completeTakeover(false);
      return;
    }
    _completeTakeover(true);
    state = state.copyWith(
      driveRestorePhase: SessionDriveRestorePhase.idle,
      clearDriveRestoreConflict: true,
    );
    try {
      final brokerProfileId = _brokerScopeKey;
      if (brokerProfileId == null) {
        return;
      }
      final store = ref.read(sessionDriveIntentStoreProvider);
      if (requestedReason == kDriveAttachReasonJoinExisting ||
          requestedReason == _offeredDriveRestore) {
        // Joining another client's active Drive proves no local creation or
        // takeover provenance. Reconnect remains conditional on that exact
        // broker owner revision instead of creating an unbounded local claim.
        // A broker-offered restore is the same: the broker's app-created
        // record authorized it, and a local copy would outlive a later
        // revocation (terminal handoff from another device).
        return;
      }
      if (requestedReason == kDriveAttachReasonTakeover ||
          requestedReason == kDriveAttachReasonLeaseRestore) {
        // Successful Drive attach: start or slide the takeover lease. The
        // store keeps a durable app-created record durable.
        await store.rememberTakeover(
          brokerProfileId: brokerProfileId,
          tool: arg.tool,
          sessionId: arg.sessionId,
        );
      } else {
        await store.rememberAppCreated(
          brokerProfileId: brokerProfileId,
          tool: arg.tool,
          sessionId: arg.sessionId,
        );
      }
    } on Object {
      // Persistence never controls transport ownership. The broker-published
      // session state remains authoritative when local storage is unavailable.
    }
  }

  void _completeTakeover(bool succeeded) {
    final result = _takeoverResult;
    _takeoverResult = null;
    if (result != null && !result.isCompleted) {
      result.complete(succeeded);
    }
  }

  void _completeHandoff(bool succeeded) {
    final result = _handoffResult;
    _handoffResult = null;
    _handoffClientMessageId = null;
    if (result != null && !result.isCompleted) {
      result.complete(succeeded);
    }
  }

  /// Slides the terminal-takeover lease after a real app mutation reached the
  /// transport.
  ///
  /// Only an existing takeover lease is refreshed — a session without one
  /// gains none, and the durable app-created preference needs no refresh.
  /// Timers, reconnects, and page views never call this.
  void _refreshDriveLeaseAfterMutation() {
    final brokerProfileId = _brokerScopeKey;
    if (brokerProfileId == null) return;
    unawaited(() async {
      try {
        final store = ref.read(sessionDriveIntentStoreProvider);
        final provenance = await store.read(
          brokerProfileId: brokerProfileId,
          tool: arg.tool,
          sessionId: arg.sessionId,
        );
        if (provenance?.kind == SessionDriveProvenanceKind.terminalTakeover) {
          await store.rememberTakeover(
            brokerProfileId: brokerProfileId,
            tool: arg.tool,
            sessionId: arg.sessionId,
          );
        }
      } on Object {
        // Lease upkeep is best-effort; the mutation itself already succeeded.
      }
    }());
  }

  Future<void> _clearDriveIntent() async {
    final brokerProfileId =
        _brokerScopeKey ??
        RosterSource.of(ref.read(activeBrokerProfileProvider))?.storageKey;
    if (brokerProfileId == null) {
      return;
    }
    await ref
        .read(sessionDriveIntentStoreProvider)
        .clear(
          brokerProfileId: brokerProfileId,
          tool: arg.tool,
          sessionId: arg.sessionId,
        );
  }

  Future<void> _clearDriveIntentBestEffort() async {
    try {
      await _clearDriveIntent();
    } on Object {
      // The ownership transition already failed. Preserve its primary error.
    }
  }

  Future<void> _retireRetryableOutboxForControlChange() async {
    final brokerProfileId = _brokerScopeKey;
    if (brokerProfileId == null) return;
    final repository = ref.read(sessionOutboxRepositoryProvider);
    final messages = await repository.loadRetryableForSession(
      arg,
      brokerProfileId: brokerProfileId,
    );
    for (final message in messages) {
      await repository.markFailed(
        message.clientMessageId,
        'Not replayed across a session ownership change.',
      );
      // A retired send is a permanent failure for exactly this row; without
      // this it would wait forever for an echo that can no longer arrive.
      _removeOptimisticPrompt(message.clientMessageId);
      if (_attachmentPromptClientMessageId == message.clientMessageId) {
        // No receipt can settle these files any more, and the prompt may have
        // run: say so instead of showing them as ready to send.
        _markAttachmentPromptUndelivered();
        state = state.copyWith(
          error: const LocalizedFailure.notice(FailureLead.attachmentDelivery),
        );
      }
    }
  }

  /// Ends the outstanding file prompt as failed, keeping its files marked.
  void _markAttachmentPromptUndelivered({bool referenceExpired = false}) {
    final result = _attachmentPromptResult;
    _attachmentPromptClientMessageId = null;
    _attachmentPromptResult = null;
    state = state.copyWith(
      stagedAttachments: [
        for (final attachment in state.stagedAttachments)
          attachment.copyWith(
            phase: SessionAttachmentUploadPhase.error,
            clearUpload: referenceExpired && !attachment.isInline,
          ),
      ],
    );
    if (result != null && !result.isCompleted) result.complete(false);
  }

  void _enqueueTranscriptPersistence(WireEvent event) {
    if (event is! HistoryWireEvent && event is! MessageWireEvent) {
      return;
    }
    final source = _connectionSource;
    final active = ref.read(activeBrokerProfileProvider);
    if (source == null ||
        active == null ||
        active.id != source.profileId ||
        active.incarnationId != source.incarnationId) {
      return;
    }
    final brokerProfileId = source.storageKey;

    // Coalesce persistence: a later snapshot fully supersedes earlier ones for
    // the same session, so keep only the latest pending snapshot rather than a
    // full-transcript serialize + row rewrite for every incoming message.
    // The window is the only owner of decoded rows; the snapshot is its open
    // tail with that tail's real boundary, so hydration never claims a
    // contiguous range that has a hole in it.
    final run = state.activeTranscriptWindow.persistableTail();
    final snapshot = SessionTranscriptSnapshot(
      brokerProfileId: brokerProfileId,
      sessionKey: arg,
      messages: run.messages,
      estimatedBytes: run.estimatedBytes,
      cursor: state.historyCursor,
      olderCursor: run.olderCursor,
      hasEarlier: run.olderCursor != null,
      headReleased: run.headReleased,
      gap: state.latestHistoryGap,
      truncation: state.latestHistoryTruncation,
      updatedAt: DateTime.now(),
    );
    final previous = _pendingTranscript;
    if (previous != null && !_cacheWriteFence.claim(previous.admission)) {
      // A clear between two coalesced events also abandons the older tickets.
      _pendingTranscriptTickets.clear();
    }
    _pendingTranscript = (
      snapshot: snapshot,
      admission: _cacheWriteFence.admitTranscript(
        brokerSourceKey: brokerProfileId,
        tool: arg.tool,
        sessionId: arg.sessionId,
      ),
      repository:
          previous?.repository ?? ref.read(sessionTranscriptRepositoryProvider),
    );

    final attachTicket = event is HistoryWireEvent
        ? event.attachTicket?.trim()
        : null;
    if (attachTicket != null && attachTicket.isNotEmpty) {
      final receiptConnection = _connection;
      if (receiptConnection != null) {
        // Remember the connection and broker each ticket arrived on so a
        // coalesced ack is never sent to a different owner after a reattach or
        // broker switch (the broker reissues the ticket on reattach instead).
        _pendingTranscriptTickets.add(
          _PendingAttachTicket(
            ticket: attachTicket,
            connection: receiptConnection,
            brokerScopeKey: brokerProfileId,
          ),
        );
      }
    }

    if (event is MessageWireEvent) {
      // One fixed deadline per batch, whatever kind of row comes: a turn of
      // tool calls would otherwise encode the whole tail for each of them. A
      // continuous stream must still reach disk, and a live row must never
      // delay an already due write or receipt. The end of a turn or of the
      // session flushes the batch at once, as every way out of it does.
      if (previous == null) {
        _transcriptSaveTimer = Timer(
          const Duration(milliseconds: 500),
          _flushTranscriptPersistence,
        );
      }
      return;
    }
    _flushTranscriptPersistence();
  }

  Future<void> _commitTranscriptSnapshot(
    _PendingTranscript pending, {
    required List<_PendingAttachTicket> tickets,
  }) async {
    final (:snapshot, :admission, :repository) = pending;
    // Snapshots are profile-scoped. If the active profile already changed away
    // from this snapshot's profile, never write it or touch its tickets; the
    // original broker reissues any unacknowledged ticket on reattach.
    final writeFence = _cacheWriteFence;
    if (_brokerScopeKey != snapshot.brokerProfileId) {
      writeFence.release(admission);
      return;
    }
    if (!writeFence.claim(admission)) {
      return;
    }
    try {
      await repository.upsert(snapshot);
    } on Object catch (error) {
      for (final ticket in tickets) {
        if (_disposed) return;
        if (_brokerScopeKey == ticket.brokerScopeKey &&
            identical(_connection, ticket.connection)) {
          try {
            await ticket.connection.sendNack(ticket.ticket);
          } on Object {
            // The durable failure remains primary; reconnect can reissue it.
          }
        }
      }
      if (!_disposed && _brokerScopeKey == snapshot.brokerProfileId) {
        state = state.copyWith(
          error: LocalizedFailure.from(error, lead: FailureLead.saveTranscript),
        );
      }
      return;
    }

    // The durable transaction covering these tickets has committed. Because a
    // later snapshot supersedes earlier ones for the same session, acking every
    // accumulated ticket after this one commit is sound.
    for (final ticket in tickets) {
      if (_disposed) return;
      if (_brokerScopeKey != ticket.brokerScopeKey ||
          !identical(_connection, ticket.connection)) {
        // Never forward an old profile/connection's ticket to a newly selected
        // broker. The original broker reissues an unacknowledged ticket on
        // reattach.
        continue;
      }
      try {
        await ticket.connection.sendAck(ticket.ticket);
      } on Object catch (error) {
        if (!_disposed && _brokerScopeKey == ticket.brokerScopeKey) {
          state = state.copyWith(
            error: LocalizedFailure.from(
              error,
              lead: FailureLead.sendTranscriptReceipt,
            ),
          );
        }
      }
    }
  }

  Future<void> _listen(
    SessionDetailConnection connection,
    int bootstrapAttempt,
  ) async {
    // Cancels are captured first and fired without awaiting: a cross-source
    // attach supersedes a hung lane rather than queuing behind it, so two
    // bodies can interleave at any await. Keeping this setup synchronous —
    // removing a broadcast listener takes effect immediately, and the cancel
    // future is only teardown ceremony — leaves no window in which a
    // superseded body could cancel or clobber the superseding lane's fresh
    // subscriptions.
    final previousStateSub = _stateSub;
    final previousEventSub = _eventSub;
    _stateSub = null;
    _eventSub = null;
    unawaited(previousStateSub?.cancel());
    unawaited(previousEventSub?.cancel());

    state = state.copyWith(
      transcriptWindow: state.transcriptWindow.invalidateQuestionAuthority(),
    );
    _stateSub = connection.stateStream.listen((status) {
      if (!_isCurrentBootstrapAttempt(bootstrapAttempt) ||
          !identical(_connection, connection)) {
        return;
      }
      if (status != SessionDetailConnectionStatus.connected) {
        _flushTranscriptPersistence();
        _interruptTurnGeneration++;
        _interruptClientMessageId = null;
        _clearHistoryPageTracking();
        _clearHistoryRefreshTracking();
        // The transport can no longer acknowledge an outstanding draft publish,
        // and whatever answers the NEXT connect may be a different broker
        // build. Forget the negotiated capability with it: the row stays dirty
        // and republishes only once the new socket's hello settles the
        // contract again.
        _forgetNegotiatedContract();
      } else {
        // DR1: one durable-draft hydration + dirty retry per connect, and one
        // bounded opportunistic maintenance pass — no polling, no keepalive.
        unawaited(_restoreLocalDraftForConnection());
        _scheduleLocalMaintenance();
      }
      final connectionErrorText = switch (status) {
        SessionDetailConnectionStatus.reconnecting ||
        SessionDetailConnectionStatus.closed =>
          connection.lastConnectionErrorMessage,
        _ => null,
      };
      final terminalAttachFailure =
          status == SessionDetailConnectionStatus.closed &&
          connectionErrorText != null &&
          !state.bootstrapState.hasFailed &&
          (state.bootstrapState.readiness ==
                  SessionDetailBootstrapReadiness.attachingSocket ||
              state.bootstrapState.isWaitingForInitialHistory);
      // Transport text is broker- or platform-authored, so it stays in the
      // disclosure while the sentence the user reads comes from the lead.
      final connectionError = connectionErrorText == null
          ? null
          : LocalizedFailure(
              lead: FailureLead.connectSession,
              kind: terminalAttachFailure
                  ? FailureKind.brokerFault
                  : FailureKind.offline,
              detail: boundedTechnicalDetail(connectionErrorText),
            );
      final bootstrapState = terminalAttachFailure
          ? state.bootstrapState.failure(
              attempt: bootstrapAttempt,
              kind: FailureKind.brokerFault,
              source: SessionDetailBootstrapFailureSource.attach,
              hasCachedMessages: state.bootstrapState.hasCachedMessages,
            )
          : state.bootstrapState;
      state = state.copyWith(
        connectionStatus: status,
        transcriptWindow: status == SessionDetailConnectionStatus.connected
            ? state.transcriptWindow
            : state.transcriptWindow.invalidateQuestionAuthority(),
        bootstrapState: bootstrapState,
        interruptPhase: status == SessionDetailConnectionStatus.connected
            ? state.interruptPhase
            : SessionInterruptPhase.idle,
        historyPageLoading:
            status == SessionDetailConnectionStatus.connected &&
            state.historyPageLoading,
        // The Restoring window survives the reattach cycle's own
        // closed→connecting transitions (the pending reason still claims it,
        // and a reconnect re-sends the same reason-tagged attach). Once no
        // drive request is pending, a non-connected socket ends the claim
        // honestly. Provenance itself is untouched either way.
        driveRestorePhase:
            status != SessionDetailConnectionStatus.connected &&
                _requestedDriveReason == null &&
                state.driveRestorePhase == SessionDriveRestorePhase.restoring
            ? SessionDriveRestorePhase.idle
            : state.driveRestorePhase,
        error: connectionError,
        clearError: connectionError == null && !_attachmentDeliveryNoticeStands,
        clearSessionInfo: status != SessionDetailConnectionStatus.connected,
        clearTransientRetryStatus: true,
        // A stream that is opening again is no longer the user's Detach.
        detachedByUser:
            status == SessionDetailConnectionStatus.connecting ||
                status == SessionDetailConnectionStatus.connected ||
                status == SessionDetailConnectionStatus.reconnecting
            ? false
            : null,
      );
      if (terminalAttachFailure) {
        _requestedDriveReason = null;
        _liveAttachArmed = false;
        _cancelInitialHistoryTimeout();
        _abortBootstrapActionRefresh(attempt: bootstrapAttempt);
        connection.disarmDriveAuthority();
        _abandonBootstrapConnection(connection, bootstrapAttempt);
      }
    });
    _eventSub = connection.events.listen((event) {
      if (!_isCurrentBootstrapAttempt(bootstrapAttempt) ||
          !identical(_connection, connection)) {
        return;
      }
      if (_handleToolSlotReply(event)) return;
      if (_handleHiddenRowRefreshReply(event)) return;
      if (_handlePromptNavigationReply(event)) return;
      if (event is HelloWireEvent ||
          (event is HistoryWireEvent && event.reset)) {
        _cancelPromptNavigation();
        _promptStartCursors.clear();
        _promptFailedCursors.clear();
        _promptNavigationUnsupported = false;
      }
      // A timed-out or superseded page is no longer part of the active cursor
      // chain. Ignore it wholesale: merging its messages would advance the
      // projection behind a retry that is still using the prior cursor.
      if (event is HistoryPageWireEvent &&
          (_historyPageRequestId == null ||
              event.clientMessageId != _historyPageRequestId)) {
        return;
      }
      // The same holds for a refresh answer: one this window is not waiting
      // for, from the cursor it still holds, would restate rows out of place.
      if (event is HistoryWireEvent &&
          event.clientMessageId != null &&
          !_acceptsHistoryRefreshAnswer(event)) {
        return;
      }
      final historyRefreshAnswer =
          event is HistoryWireEvent && event.clientMessageId != null;
      if (event is HelloWireEvent) _startHistoryNavigationEpoch();
      final brokerProfileId = _brokerScopeKey;
      if (brokerProfileId != null &&
          (event is HistoryWireEvent ||
              event is HistoryPageWireEvent ||
              event is MessageWireEvent)) {
        _transcriptScopeKey = brokerProfileId;
      }
      if (event is HelloWireEvent && brokerProfileId != null) {
        _brokerContractRevision = event.brokerContract.revision;
        // DR1: the draft capability is now known. A dirty row that deferred its
        // publish rather than risk the legacy last-writer-wins relay goes out
        // now, without another keystroke.
        _onDraftContractNegotiated();
        unawaited(_persistBrokerHello(brokerProfileId, event));
      }
      var authoritativeDelta = false;
      var rowsReleased = false;
      final retryMutation = _transientRetryMutation(
        event,
        bootstrapAttempt: bootstrapAttempt,
        eventSequence: ++_retryEventSequence,
      );
      final clearCommandProgress = _eventCompletesCommandProgress(event);
      if (clearCommandProgress) {
        _commandProgressTimer?.cancel();
        _commandProgressTimer = null;
      }
      final previousSessionStatus = state.sessionInfo?.status;
      final previousControl = SessionControlView.fromSessionDetail(
        info: state.sessionInfo,
        authority: state.connectionAuthority,
        joinExisting: state.joinExisting,
      );
      final sessionInfo = switch (event) {
        SessionWireEvent(:final info) => _admitSessionOwnerProjection(
          state.sessionInfo,
          retainNewerSessionVisibility(info, state.sessionInfo),
        ),
        MessageWireEvent(:final message) => _foldStatusMessage(
          state.sessionInfo,
          message,
        ),
        _ => state.sessionInfo,
      };
      final connectionAuthority = event is SessionWireEvent
          ? event.authority
          : state.connectionAuthority;
      final joinExisting =
          event is SessionWireEvent &&
              _joinMatchesOwner(event.joinExisting, sessionInfo?.sessionOwner)
          ? event.joinExisting
          : event is SessionWireEvent
          ? null
          : state.joinExisting;
      // The offer's premise is that nobody drives. An offer riding a frame
      // whose owner projection lost to a newer held one (or that names an
      // owner) describes a state this client no longer believes in.
      final restoreDrive = event is SessionWireEvent
          ? sessionInfo?.sessionOwner?.state == SessionOwnerState.none
                ? event.restoreDrive
                : null
          : state.restoreDrive;
      final nextControl = SessionControlView.fromSessionDetail(
        info: sessionInfo,
        authority: connectionAuthority,
        joinExisting: joinExisting,
      );
      if (event is SessionWireEvent) {
        if (previousControl.pill != nextControl.pill ||
            previousControl.canPrompt != nextControl.canPrompt) {
          final draft = _localDraft;
          developer.log(
            'session-control source=${_brokerScopeKey ?? 'none'} '
            'session=${arg.tool}/${arg.sessionId} '
            'socketGeneration=$bootstrapAttempt '
            'state=${sessionInfo?.status.name ?? 'unknown'} '
            'control=${previousControl.pill.name}->${nextControl.pill.name} '
            'driveState='
            '${sessionInfo?.control?.drive.state.name ?? 'unknown'} '
            'terminalSyncActive='
            '${sessionInfo?.control?.terminalSync.active ?? false} '
            'canPrompt=${nextControl.canPrompt} '
            'draftRevision=${draft?.baseBrokerRevision ?? -1} '
            'localMutationVersion=${draft?.mutationVersion ?? -1}',
            name: 'cosyncing.session-sync',
          );
        }
      }
      final turnEnded =
          previousSessionStatus == SessionStatus.working &&
          sessionInfo?.status != SessionStatus.working;
      if (turnEnded) {
        _interruptTurnGeneration++;
      }
      // R0b: this socket observes the turn boundary before the roster journal
      // can round-trip it. Publishing here is what makes the roster and this
      // page converge on the same transition in the same frame.
      _publishAuthoritativeStatus(event, sessionInfo);
      final interruptPhase = sessionInfo?.status == SessionStatus.working
          ? state.interruptPhase
          : SessionInterruptPhase.idle;
      final interruptNack = switch (event) {
        NackWireEvent(:final clientMessageId) =>
          clientMessageId == _interruptClientMessageId,
        _ => false,
      };
      if (sessionInfo?.status != SessionStatus.working) {
        _interruptClientMessageId = null;
      } else if (interruptNack) {
        _interruptClientMessageId = null;
      }
      final effectiveInterruptPhase = interruptNack
          ? SessionInterruptPhase.idle
          : interruptPhase;
      _advanceBootstrapStateForHistoryEvent(event, bootstrapAttempt);
      final requestedHistoryCursor = _historyPageCursorInFlight;
      final requestedHistoryLimit = _historyPageLimitInFlight;
      final requestedNewer = _historyPageNewer;
      final requestedHistoryUntil = _historyPageUntilInFlight;
      var historyPageLoading = state.historyPageLoading;
      LocalizedFailure? historyPageError;
      String? historyPageErrorCode;
      Map<String, String>? historyRefusedCursors;
      var clearHistoryPageError = false;
      // Hello starts a wire connection epoch even if transport status was
      // coalesced. Cursor continuity does not prove adapter continuity.
      var transcriptWindow = event is HelloWireEvent
          ? state.transcriptWindow.invalidateQuestionAuthority()
          : state.transcriptWindow;
      var pageRejection = TranscriptHistoryPageRejection.none;
      var pageAdoptedSessionStart = false;
      switch (event) {
        case HistoryWireEvent():
          // The reconnect's own answer, a reset with no gap, only capped what
          // was persisted since this window's cursor: its pages stay. Only a
          // broker that pages forward (contract revision 28) can fill the gap
          // it leaves from its older edge, where the rows kept there begin.
          final catchUp =
              !historyRefreshAnswer &&
              _awaitingReconnectFrame &&
              event.reset &&
              event.gap == null &&
              event.newerHistory &&
              transcriptWindow.historyCursor != null;
          if (!historyRefreshAnswer) _awaitingReconnectFrame = false;
          _newerHistoryOffered = event.newerHistory;
          final liveBefore = transcriptWindow.liveRowsWithoutBoundary;
          transcriptWindow = transcriptWindow.applyHistory(
            event,
            preserveMessageKey: _historyViewportAnchorKey,
            inView: liveHistoryViewportRowKeys,
            catchUp: catchUp,
            optimisticPrompts: state.optimisticPrompts,
            onCurrentDelta: () => authoritativeDelta = true,
          );
          _afterHistoryFrame(
            transcriptWindow.historyCursor,
            refreshAnswer: historyRefreshAnswer,
            reset: event.reset,
          );
          if (historyRefreshAnswer) {
            _onHistoryRefreshAnswered(
              before: liveBefore,
              after: transcriptWindow.liveRowsWithoutBoundary,
            );
          }
        case HistoryPageWireEvent() when requestedHistoryCursor != null:
          final TranscriptHistoryPageMutation mutation;
          if (!requestedNewer) {
            mutation = transcriptWindow.prependPage(
              event,
              requestedCursor: requestedHistoryCursor,
              preserveMessageKey: _historyViewportAnchorKey,
              inView: historyViewportRowKeys,
              reportView: historyReportView,
            );
          } else if (!event.isNewer || requestedHistoryUntil == null) {
            // A broker that ignores the direction answers with an older page,
            // which is never applied as a newer one. It stays refused for
            // this attach.
            _newerPagingRefused = true;
            mutation = TranscriptHistoryPageMutation(
              window: transcriptWindow,
              rejection: TranscriptHistoryPageRejection.stale,
            );
          } else {
            mutation = transcriptWindow.insertNewerPage(
              event,
              requestedCursor: requestedHistoryCursor,
              until: requestedHistoryUntil,
              preserveMessageKey: _historyViewportAnchorKey,
              inView: historyViewportRowKeys,
              reportView: historyReportView,
            );
          }
          transcriptWindow = mutation.window;
          pageRejection = mutation.rejection;
          pageAdoptedSessionStart = mutation.adoptedSessionStart;
        case MessageWireEvent(:final message):
          transcriptWindow = transcriptWindow.applyLiveMessage(
            message,
            protectedKey: _historyViewportAnchorKey,
            inView: liveHistoryViewportRowKeys,
            onRowsReleased: () => rowsReleased = true,
          );
        case _:
          break;
      }
      // With tool calls shown, no row stays a shell beyond the page asked for
      // to replace the reader's (see [setHistoryReportView]).
      final beforeNavigation = transcriptWindow;
      if (_promptNavigation != null &&
          !identical(transcriptWindow, state.transcriptWindow)) {
        transcriptWindow = transcriptWindow.reservePromptNavigation(
          preserveMessageKey: _historyViewportAnchorKey,
          inView: historyViewportRowKeys,
        );
      }
      if (!historyReportView &&
          _hiddenRowRefresh == null &&
          transcriptWindow.holdsHiddenRowShells) {
        transcriptWindow = transcriptWindow.releaseHiddenRowShells().window;
      }
      if (!identical(beforeNavigation, transcriptWindow) &&
          transcriptWindow.messageCount < beforeNavigation.messageCount) {
        rowsReleased = true;
      }
      final acceptedHistoryPage =
          pageRejection == TranscriptHistoryPageRejection.none;
      // A page too large to keep beside the rows the window must hold is
      // retried smaller; only a single row that still does not fit is final.
      final retryHistoryPageLimit =
          pageRejection == TranscriptHistoryPageRejection.overBudget &&
              requestedHistoryCursor != null &&
              (requestedHistoryLimit ?? kTranscriptHistoryPageMessages) > 1
          ? (requestedHistoryLimit ?? kTranscriptHistoryPageMessages) ~/ 2
          : null;
      if (event is HistoryWireEvent && !historyRefreshAnswer) {
        historyPageLoading = false;
        _clearHistoryPageTracking();
        clearHistoryPageError = true;
        historyRefusedCursors = const {};
      } else if (event is NackWireEvent &&
          _isHistoryRefreshRequest(event.clientMessageId)) {
        // A background request: its refusal changes when the next one is
        // asked for, and is not the reader's error.
        _onHistoryRefreshRefused(event.clientMessageId!, event.code);
      } else if (event is HistoryPageWireEvent &&
          (_historyPageRequestId == null ||
              event.clientMessageId == _historyPageRequestId)) {
        historyPageLoading = false;
        _clearHistoryPageTracking();
        _lastHistoryPageAwaitsReader =
            pageRejection == TranscriptHistoryPageRejection.noRoom;
        if (acceptedHistoryPage ||
            pageRejection == TranscriptHistoryPageRejection.stale ||
            pageRejection == TranscriptHistoryPageRejection.noRoom ||
            retryHistoryPageLimit != null) {
          // A stale page answers a boundary a replacement or release already
          // moved past: nothing failed, and the reader's next scroll asks for
          // the boundary the window holds now. A page refused for want of
          // room is no failure either: the window takes it once the reader
          // reaches another page (see [lastHistoryPageAwaitsReader]).
          clearHistoryPageError = true;
        } else if (pageRejection == TranscriptHistoryPageRejection.noProgress) {
          // The same boundary asked for again at once would get the same
          // answer, so this is a failure that can pass: it waits out a
          // backoff before the next attempt, as a refusal of that kind does.
          historyPageErrorCode = kHistoryPageNoProgressCode;
          historyPageError = const LocalizedFailure.notice(
            FailureLead.loadEarlierHistory,
          );
        } else {
          historyPageErrorCode = 'HISTORY_PAGE_CLIENT_RESOURCE_LIMIT';
          historyPageError = const LocalizedFailure.notice(
            FailureLead.historyPageMemoryBudget,
          );
        }
      } else if (event is NackWireEvent &&
          event.clientMessageId != null &&
          event.clientMessageId == _historyPageRequestId) {
        historyPageLoading = false;
        _clearHistoryPageTracking();
        if (isHistoryCursorRefusalCode(event.code) &&
            requestedHistoryCursor != null) {
          // The broker no longer has that position: the range it is an edge
          // of stops paging, and every other range pages as usual.
          historyRefusedCursors = {
            ...state.historyRefusedCursors,
            requestedHistoryCursor: event.code,
          };
        } else {
          historyPageErrorCode = event.code;
          historyPageError = isHistoryCursorRefusalCode(event.code)
              ? const LocalizedFailure.notice(FailureLead.historyPageDiverged)
              : LocalizedFailure(
                  lead: FailureLead.loadEarlierHistory,
                  detail: boundedTechnicalDetail(
                    '${event.code}: ${event.message}',
                  ),
                );
        }
      } else if (event is UnknownWireEvent &&
          event.kind == 'history-page' &&
          _historyPageRequestId != null) {
        historyPageLoading = false;
        _clearHistoryPageTracking();
        historyPageError = const LocalizedFailure.notice(
          FailureLead.historyPageMalformed,
        );
      }
      // A standing agent-owned refusal is a claim about the session this frame
      // just re-described. `sessionInfo` is replaced wholesale here, so once an
      // AUTHORITATIVE session frame stops classifying the session as
      // `subagent`, the Fork tile re-enables (chrome reads
      // `state.isAgentOwnedSession`) while the refusal text underneath it would
      // otherwise survive — an enabled control sitting above a status line that
      // says it is impossible. It also still gates `forkSession()`, so a
      // reclassified session would refuse locally and never reach the broker.
      // Only `SessionWireEvent` counts: `_foldStatusMessage` derives info from
      // a status message and is not a re-classification.
      final clearAgentOwnedForkRefusal =
          event is SessionWireEvent &&
          state.forkSessionActionState.refusal ==
              SessionActionRefusal.agentOwnedSession &&
          event.info.origin != SessionOrigin.subagent;
      final wireHistoryStartReached = switch (event) {
        // A frame the broker could not read history for proves nothing about
        // where this session starts, whatever else it carries (H1c). This arm
        // is first on purpose: it also RETRACTS an earlier true marker, since a
        // source that has outgrown the bounded readers can no longer support
        // the claim that its start was reached.
        HistoryWireEvent(:final gap)
            when isHistoryUnavailableGapCode(gap?.code) =>
          false,
        // The wire fields alone are not enough: a reset under the count/byte
        // budget evicts the frame's own prefix locally (and a retained
        // browsing anchor prepends mid-session rows), so the window's head is
        // no longer the frame's head and the start claim does not survive the
        // fold.
        HistoryWireEvent(:final reset, :final hasEarlier, :final truncated)
            when reset =>
          !hasEarlier && truncated == null,
        // An exact reload of a released range that began at the session start
        // restores that start even when the broker's walk, stopping at the
        // requested row count, reports more history behind it.
        // A newer page's end is the current end of history, not its start.
        HistoryPageWireEvent(:final endOfHistory)
            when acceptedHistoryPage && !requestedNewer =>
          endOfHistory || pageAdoptedSessionStart,
        _ => state.historyStartReached,
      };
      // The claim is also structural: it holds only while the window's oldest
      // retained row is the session's first. Releasing the start page, a
      // retained browsing anchor in front of a reset, or rows released with no
      // boundary all move the head away from it, whichever event carried the
      // claim.
      final historyStartReached =
          wireHistoryStartReached &&
          transcriptWindow.olderHistoryCursor == null &&
          !transcriptWindow.leadingEdgeReleased;
      final optimisticAfterEvent = _optimisticPromptsAfterEvent(
        state.optimisticPrompts,
        state.transcriptClientKeys,
        event,
        transcriptWindow,
        authoritativeDelta: authoritativeDelta,
      );
      // Streaming an existing row or appending to the tail cannot change
      // the relative order of a prompt and its anchor. A budget release
      // can remove either, even on a size-only update of an existing row.
      var prompts = optimisticAfterEvent.prompts;
      if ((rowsReleased ||
              event is HistoryWireEvent ||
              event is HistoryPageWireEvent ||
              !identical(prompts, state.optimisticPrompts)) &&
          prompts.any((p) => p.isDelivered || !p.isLocal)) {
        prompts = retireSettledOptimisticHolders(
          prompts,
          transcriptWindow.transcriptMessages,
          authoritativeDelta: authoritativeDelta && event is HistoryWireEvent
              ? event.messages
              : null,
        );
      }
      state = state.copyWith(
        events: appendSessionDetailEventLog(state.events, event),
        transcriptWindow: transcriptWindow,
        // U5: an accepted full replay is the ONLY local transcript-
        // replacement boundary; this covers automatic reconnect replays that
        // never go through attach() and therefore never advance the bootstrap
        // attempt.
        transcriptResetGeneration: event is HistoryWireEvent && event.reset
            ? state.transcriptResetGeneration + 1
            : null,
        sessionInfo: sessionInfo,
        connectionAuthority: connectionAuthority,
        clearConnectionAuthority:
            event is SessionWireEvent && connectionAuthority == null,
        joinExisting: joinExisting,
        clearJoinExisting: event is SessionWireEvent && joinExisting == null,
        restoreDrive: restoreDrive,
        clearRestoreDrive: event is SessionWireEvent && restoreDrive == null,
        interruptPhase: effectiveInterruptPhase,
        optimisticPrompts: identical(prompts, state.optimisticPrompts)
            ? null
            : prompts,
        transcriptClientKeys:
            identical(
              optimisticAfterEvent.clientKeys,
              state.transcriptClientKeys,
            )
            ? null
            : optimisticAfterEvent.clientKeys,
        clearCommandProgress: clearCommandProgress,
        historyPageLoading: historyPageLoading,
        historyPageError: historyPageError,
        historyPageErrorCode: historyPageErrorCode,
        historyRefusedCursors: historyRefusedCursors,
        clearHistoryPageError: clearHistoryPageError,
        historyStartReached: historyStartReached,
        clearError:
            !_attachmentDeliveryNoticeStands &&
            (event is! ErrorWireEvent ||
                connection.state != SessionDetailConnectionStatus.closed ||
                connection.lastConnectionErrorMessage == null),
        forkSessionActionState: clearAgentOwnedForkRefusal
            ? const SessionActionState.idle()
            : null,
        transientRetryStatus: retryMutation.status,
        clearTransientRetryStatus:
            retryMutation.replace && retryMutation.status == null,
      );
      if (event is SessionWireEvent) {
        if (_liveAttachArmed && !nextControl.canMutate) {
          // A live owner can be demoted after the socket opens (for example,
          // when another Kimi client writes during a stream outage). The
          // current connection is already read-only, but SessionConnection
          // preserves its mode across reconnects. Disarm it now so a later
          // network reconnect cannot keep trying to reclaim a lost owner.
          _liveAttachArmed = false;
          connection.disarmDriveAuthority();
        }
        // Wait for the new attach's authoritative control frame before replay.
        // Replaying on the bare `connected` transition can race ahead of that
        // frame and send into Observe using stale pre-reattach ownership.
        unawaited(_replayRetryableOutbox());
        unawaited(_syncDriveIntent(sessionInfo!));
        if (_handoffResult != null) {
          final ownerState = sessionInfo.sessionOwner?.state;
          if (ownerState == SessionOwnerState.none ||
              ownerState == SessionOwnerState.terminalSync) {
            _completeHandoff(true);
          }
        }
        if (joinExisting != null) {
          unawaited(_joinExistingDriver(joinExisting));
        } else if (restoreDrive != null) {
          unawaited(_restoreOfferedDrive(restoreDrive));
        }
        if (!previousControl.canPrompt && nextControl.canPrompt) {
          _onDraftMutationAuthorityGained();
        }
        if (state.driveRestorePhase == SessionDriveRestorePhase.conflict &&
            nextControl.canMutate) {
          // The denial note must survive the broker's ordinary Observe
          // fallback frames (attach-conflict is immediately followed by the
          // fallback session frame). It clears only when the app genuinely
          // mutates again — Driving or active terminal sync — or when a user
          // action supersedes it.
          state = state.copyWith(
            driveRestorePhase: SessionDriveRestorePhase.idle,
            clearDriveRestoreConflict: true,
          );
        }
      } else if (event is NackWireEvent &&
          event.clientMessageId == _handoffClientMessageId) {
        _completeHandoff(false);
      } else if (event is AttachConflictWireEvent) {
        // Structured arbitration answer: the broker denied the restore and
        // continued this socket as Observe. Stop claiming Drive, keep the
        // provenance — only explicit user exits erase it — and surface the
        // machine reason so the manual Take over path stays discoverable.
        _requestedDriveReason = null;
        _liveAttachArmed = false;
        connection.disarmDriveAuthority();
        _completeTakeover(false);
        _completeHandoff(false);
        state = state.copyWith(
          driveRestorePhase: SessionDriveRestorePhase.conflict,
          driveRestoreConflict: SessionDriveRestoreConflict(
            reason: event.reason,
            code: event.code,
            message: event.message,
          ),
        );
      } else if (event is EndedWireEvent) {
        _requestedDriveReason = null;
        _liveAttachArmed = false;
        _completeHandoff(false);
        _establishedAttachIntent = null;
        unawaited(_clearDriveIntentBestEffort());
      } else if (event is ErrorWireEvent && _handoffResult != null) {
        _completeHandoff(false);
      }
      _enqueueTranscriptPersistence(event);
      if (turnEnded || event is EndedWireEvent) {
        _flushTranscriptPersistence();
      }
      if (event is HistoryWireEvent || event is MessageWireEvent) {
        // State is committed by here, so the transcript this reads is the one
        // the frame just produced.
        retractRecoveredPromptOfferInTranscript();
      }
      if (event is DraftWireEvent) {
        unawaited(_handleSharedDraftEvent(event));
      }
      unawaited(_handleOutboxReceipt(event));
      if (retryHistoryPageLimit != null && requestedHistoryCursor != null) {
        unawaited(
          requestedNewer && requestedHistoryUntil != null
              ? _loadNewerHistoryCoordinated(
                  cursor: requestedHistoryCursor,
                  until: requestedHistoryUntil,
                  limit: retryHistoryPageLimit,
                )
              : _loadEarlierHistoryCoordinated(
                  limit: retryHistoryPageLimit,
                  cursor: requestedHistoryCursor,
                ),
        );
      }
      if (event is MessageWireEvent ||
          event is SessionWireEvent ||
          event is HistoryWireEvent) {
        _maybeRequestHistoryRefresh(turnEnded: turnEnded);
      }
      if ((event is HistoryWireEvent && !historyRefreshAnswer) || turnEnded) {
        _queueToolSlotReloads(recheck: turnEnded);
      }
    });
  }

  /// Publishes an authoritative live status observation to the single owner.
  ///
  /// Only the two authoritative sources are published: the broker's own
  /// `session` frame, and a canonical `status` message that actually moved the
  /// cached [SessionInfo]. Every other frame leaves the registry alone, so a
  /// stream of tool output cannot restate a status this socket never observed.
  ///
  /// The observation is floored at the roster revision this client has already
  /// applied, which is what stops a roster snapshot generated *before* this
  /// frame from overwriting it later.
  void _publishAuthoritativeStatus(WireEvent event, SessionInfo? sessionInfo) {
    if (sessionInfo == null) return;
    final authoritative =
        event is SessionWireEvent ||
        (event is MessageWireEvent &&
            event.message.type == AgentMessageType.status);
    if (!authoritative) return;
    // Bind the observation to the source this SOCKET was opened against, not to
    // whatever profile happens to be active when the frame lands. A profile
    // whose endpoint was edited keeps its id, so a late frame from the retired
    // broker would otherwise be published as the new broker's truth.
    final source = _connectionSource;
    if (source == null) return;
    final rosterState = ref.read(sessionListControllerProvider);
    final currentSource =
        rosterState.source ??
        RosterSource.of(ref.read(activeBrokerProfileProvider));
    if (currentSource != null && currentSource != source) return;
    if (event is SessionWireEvent && sessionInfo.titlePending != true) {
      ref
          .read(openSessionsControllerProvider.notifier)
          .renameSessionTitle(
            sessionInfo.tool,
            sessionInfo.id,
            sessionInfo.title,
          );
      ref
          .read(sessionListControllerProvider.notifier)
          .renameSessionTitle(
            sessionInfo.tool,
            sessionInfo.id,
            sessionInfo.title,
          );
    }
    ref
        .read(sessionStatusRegistryProvider.notifier)
        .publishLive(
          source: source,
          tool: sessionInfo.tool,
          sessionId: sessionInfo.id,
          status: sessionInfo.status,
          rosterRevisionFloor: rosterState.revision,
          updatedAt: sessionInfo.updatedAt,
        );
  }

  /// Folds a canonical `status` message into the cached [SessionInfo].
  ///
  /// The broker also pushes a `session` frame on a run-state transition, but an
  /// older broker does not — without this the cached info keeps reporting
  /// `working` for the rest of the attach.
  ///
  /// Deliberately narrow: `running` promotes to [SessionStatus.working], and
  /// `idle` only demotes a session that is currently `working`. A `needs-input`
  /// session is left alone because the detail state does not track pending
  /// permission/question requests, so it cannot tell that the block cleared —
  /// only the broker's own `session` frame can.
  static SessionInfo? _foldStatusMessage(SessionInfo? info, AgentMessage msg) {
    if (info == null) return null;
    final next = switch (msg.agentMessageStatus) {
      AgentMessageStatus.running => SessionStatus.working,
      AgentMessageStatus.idle when info.status == SessionStatus.working =>
        SessionStatus.idle,
      _ => null,
    };
    if (next == null || next == info.status) return info;
    // Round-trip rather than rebuild field-by-field: SessionInfo has no
    // copyWith, and enumerating 25 fields here would silently drop any field
    // added to the contract later.
    return SessionInfo.fromJson({
      ...info.toJson(),
      'status': _statusWireValue(next),
    });
  }

  static String _statusWireValue(SessionStatus status) => switch (status) {
    SessionStatus.working => 'working',
    SessionStatus.needsInput => 'needs-input',
    SessionStatus.idle => 'idle',
  };

  ({SessionTransientRetryStatus? status, bool replace}) _transientRetryMutation(
    WireEvent event, {
    required int bootstrapAttempt,
    required int eventSequence,
  }) {
    if (arg.tool != 'opencode') return (status: null, replace: false);
    final current = state.transientRetryStatus;
    switch (event) {
      case MessageWireEvent(:final message)
          when message.type == AgentMessageType.status:
        final detail = message.statusDetail;
        final source = _connectionSource;
        if (message.agentMessageStatus == AgentMessageStatus.running &&
            detail != null &&
            source != null &&
            state.source == source) {
          return (
            status: SessionTransientRetryStatus(
              providerDetail: detail,
              source: source,
              sessionId: arg.sessionId,
              attachGeneration: bootstrapAttempt,
              eventSequence: eventSequence,
            ),
            replace: true,
          );
        }
        return (status: null, replace: current != null);
      case MessageWireEvent(:final message)
          when message.type == AgentMessageType.modelOutput ||
              message.type == AgentMessageType.thinking ||
              message.type == AgentMessageType.toolCall ||
              message.type == AgentMessageType.toolResult ||
              message.type == AgentMessageType.agentActivity ||
              message.type == AgentMessageType.error:
        return (status: null, replace: current != null);
      case HistoryWireEvent(:final reset) when reset:
        return (status: null, replace: current != null);
      case SessionWireEvent(:final info)
          when info.status != SessionStatus.working:
        return (status: null, replace: current != null);
      // A refused boundary refresh or history page is the reader's navigation,
      // not the turn: the provider may still be retrying.
      case NackWireEvent(:final clientMessageId)
          when _isHistoryNavigationId(clientMessageId):
        return (status: null, replace: false);
      case EndedWireEvent() || NackWireEvent():
        return (status: null, replace: current != null);
      case _:
        return (status: null, replace: false);
    }
  }

  /// Fires one coalesced maintenance pass; opportunistic cleanup must never
  /// break the session lifecycle, so every failure is contained here.
  void _scheduleLocalMaintenance() {
    try {
      final profileId = _brokerScopeKey;
      unawaited(
        ref.read(sessionLocalMaintenanceProvider).runOnce().then((report) {
          // Maintenance writes draft rows this controller caches, from outside
          // its serialized chain. When it touched THIS session's row the cache
          // is stale, and the row it wrote is usually a recovered prompt that
          // has to be offered back — so drop the cache and re-run hydration,
          // which reloads and surfaces the recovery banner.
          if (_disposed || profileId == null) return;
          final key = draftMutationKey(
            brokerProfileId: profileId,
            sessionKey: arg,
          );
          if (!report.mutatedDraftKeys.contains(key)) return;
          _draftCacheGeneration++;
          _loadedDraftScopeKey = null;
          _draftHydrated = false;
          unawaited(_restoreLocalDraftForConnection());
        }, onError: (Object _) {}),
      );
    } on Object {
      // Maintenance is opportunistic by contract.
    }
  }

  Future<void> _persistBrokerHello(
    String brokerProfileId,
    HelloWireEvent hello,
  ) async {
    // The store is keyed by BROKER PROFILE, so what goes in it must be a fact
    // about the pairing. On a socket that declared itself read-only, the
    // hello's `compatibility.readOnly` is this session's doing — the negotiated
    // status is unchanged and every other socket to the same broker is
    // writable. Persisting it would mark the whole broker read-only from one
    // unreadable session, and the same record feeds global client-update
    // guidance, so it would suppress that too.
    //
    // Skipped rather than rewritten: the client knows the flag is its own, but
    // not what the broker would have negotiated without it, and inventing that
    // value is worse than keeping the last one this broker actually stated.
    // Any ordinary session refreshes the record.
    //
    // A hard incompatibility OUTRANKS that, and is therefore checked first: the
    // broker negotiates `readOnly` only in that state, so it is a fact about
    // the pairing whichever socket observed it, and it is exactly what global
    // update guidance needs. A socket can be both — an old client can also meet
    // a mode it cannot read — and dropping the record then would hide the one
    // problem the user can actually act on.
    final incompatible =
        hello.compatibility.status ==
        BrokerClientCompatibilityStatus.hardIncompatible;
    if (!incompatible && (_connection?.readOnly ?? false)) return;
    try {
      await ref
          .read(brokerIdentityStoreProvider)
          .writeHello(brokerProfileId, hello);
      ref.invalidate(brokerHelloIdentityProvider(brokerProfileId));
    } on Object {
      // Compatibility enforcement remains live even if local identity history
      // cannot be written. A later hello or health refresh can retry storage.
    }
  }

  Future<void> _handleOutboxReceipt(WireEvent event) async {
    switch (event) {
      case AckWireEvent(
        ackKind: 'client-message',
        :final clientMessageId,
        :final pending,
        :final draftCleared,
        :final draftRevision,
      ):
        if (clientMessageId == null || clientMessageId.isEmpty) {
          return;
        }
        if (pending) {
          // Our own replay collided with the original, still executing. Not a
          // receipt, so this must not mark the row delivered -- but not a
          // failure either, and the attempt the replay spent bought nothing.
          // Give it back and stay live, so the row is still replaying when the
          // journal turns terminal and hands back the real result.
          //
          // Before this, three such answers exhausted
          // `sessionOutboxMaxAttempts` for any prompt held behind a permission
          // gate. Maintenance then expired the row and RESTORED its prompt
          // into the durable draft, putting an already-executed
          // `rm -f <path> && touch <path>` back in every client's composer.
          await ref
              .read(sessionOutboxRepositoryProvider)
              .markStillInFlight(clientMessageId);
          return;
        }
        // DR1: the prompt landed, but the handoff only completes when the
        // broker also confirms the shared draft was durably cleared; otherwise
        // the row becomes a conditional pending clear that retries.
        //
        // The draft transition is persisted BEFORE the outbox is marked
        // delivered, and the mark is skipped when it could not be. The reverse
        // order has a crash window: a delivered outbox row beside a
        // still-submitted draft row reconciles on reopen by deleting the draft,
        // so dying in between would silently discard the failed clear's retry.
        // Dying the other way round only replays the prompt, which the broker
        // deduplicates by client message id.
        final draftSettled = await _handleDraftAfterDelivered(
          clientMessageId,
          draftCleared: draftCleared,
          draftRevision: draftRevision,
        );
        if (!draftSettled) return;
        await ref
            .read(sessionOutboxRepositoryProvider)
            .markDelivered(clientMessageId);
        if (_attachmentPromptClientMessageId == clientMessageId) {
          state = state.copyWith(
            clearStagedAttachments: true,
            clearError: true,
          );
          if (!(_attachmentPromptResult?.isCompleted ?? true)) {
            _attachmentPromptResult?.complete(true);
          }
          _attachmentPromptClientMessageId = null;
          _attachmentPromptResult = null;
        }
        _scheduleLocalMaintenance();
      case NackWireEvent(:final clientMessageId, :final code, :final message):
        // A refused history read settles in the history handling; it sent
        // nothing the outbox or the composer holds.
        if (clientMessageId == null ||
            clientMessageId.isEmpty ||
            _isHistoryNavigationId(clientMessageId)) {
          return;
        }
        final detail = message.isEmpty ? code : message;
        // A broker nack is a completed, deduplicated result for this exact
        // clientMessageId. Replaying the same id can only return the cached
        // failure; only transport exceptions remain retryable.
        await ref
            .read(sessionOutboxRepositoryProvider)
            .markFailed(clientMessageId, detail);
        _removeOptimisticPrompt(clientMessageId);
        // DR1: terminal delivery failure restores/exposes the unsent text.
        // Except when the nack cannot say the prompt went unexecuted: a
        // duplicate-id conflict answers a mutation that may already have run,
        // and an unknown outcome says so in its own name.
        await _restoreDraftForFailedSend(
          clientMessageId,
          outcomeAmbiguous:
              code == 'CLIENT_MESSAGE_ID_CONFLICT' ||
              code == 'CLIENT_MESSAGE_OUTCOME_UNKNOWN',
        );
        final isAttachmentFailure =
            _attachmentPromptClientMessageId == clientMessageId;
        if (isAttachmentFailure) {
          final referenceExpired =
              code == 'STAGED_ATTACHMENT_EXPIRED' ||
              code == 'STAGED_ATTACHMENT_NOT_FOUND';
          _markAttachmentPromptUndelivered(referenceExpired: referenceExpired);
        }
        _scheduleLocalMaintenance();
        state = state.copyWith(
          error: isAttachmentFailure
              ? const LocalizedFailure.notice(FailureLead.attachmentDelivery)
              : LocalizedFailure(
                  lead: FailureLead.sendPrompt,
                  detail: boundedTechnicalDetail(detail),
                ),
        );
      case _:
        return;
    }
  }

  /// Whether the error on screen explains files still marked undelivered.
  ///
  /// Such a notice is the only place that says why the chips read "Not
  /// delivered", so it stays until the user acts on those files (sends again,
  /// replaces, removes or adds one), never just until the next wire event.
  bool get _attachmentDeliveryNoticeStands =>
      state.error?.lead == FailureLead.attachmentDelivery &&
      state.stagedAttachments.any(
        (attachment) => attachment.phase == SessionAttachmentUploadPhase.error,
      );

  /// Sends a user prompt through the active session connection.
  ///
  /// The trimmed prompt must be non-empty and the session must be connected.
  /// Returns `true` only when the prompt was accepted by the transport.
  ///
  /// [permissionMode] is the composer's selected approval mode; omitting it
  /// leaves the session in whatever mode it already holds.
  Future<bool> sendPrompt(
    String text, {
    SessionCurrentModel? model,
    String? permissionMode,
  }) => _sendPromptCoordinated(
    text,
    model: model,
    permissionMode: permissionMode,
  );

  Future<bool> sendDraft(String text) => _sendDraftCoordinated(text);

  /// Interrupts the current working turn via an advertised stop/abort action.
  Future<SessionInterruptOutcome> interruptCurrentTurn() =>
      _interruptCurrentTurnCoordinated();

  Future<bool> sendPlanAction(PlanActionRequest request) =>
      _sendPlanActionCoordinated(request);

  Future<bool> sendArtifactInteraction(ArtifactInteractionRequest request) =>
      _sendArtifactInteractionCoordinated(request);

  Future<bool> sendAttachTicketReceipt(
    String attachTicket, {
    required bool accepted,
  }) => _sendAttachTicketReceiptCoordinated(attachTicket, accepted: accepted);

  Future<bool> loadEarlierHistory({
    int limit = kTranscriptHistoryPageMessages,
    String? cursor,
  }) => _loadEarlierHistoryCoordinated(limit: limit, cursor: cursor);

  /// Whether older messages may be on this device while the server does not
  /// answer. False once a look found none.
  bool get offersSavedHistory =>
      !_savedHistoryMissing &&
      _transcriptScopeKey != null &&
      state.connectionStatus != SessionDetailConnectionStatus.connected &&
      ref.read(conversationArchiveProvider) != null;

  /// Whether explicit prompt navigation owns or is waiting for the page slot.
  bool get promptNavigationActive => _promptNavigation != null;

  /// Whether this connection supports existing backward history requests.
  bool get canFindPreviousPrompt =>
      !_promptNavigationUnsupported && _connection is SessionHistoryConnection;

  /// A validated backward boundary whose preceding range has no user rows.
  bool promptStartKnownAt(String cursor) =>
      _promptStartCursors.contains(cursor);

  /// A prompt-search boundary refused permanently for this source generation.
  bool promptSearchBlockedAt(String cursor) =>
      _promptFailedCursors.contains(cursor);

  /// Scans pages without rendering them, then adopts the nearest user row.
  Future<PromptNavigationResult> findPreviousPrompt(
    String cursor, {
    String? sourceCursor,
  }) => _searchHistory(cursor, sourceCursor: sourceCursor);

  /// Uses the same bounded history reader as Previous prompt, but a text
  /// search never consumes or produces proof that a range has no prompts.
  Future<PromptNavigationResult> findEarlierMessage(
    String cursor, {
    required bool Function(AgentMessage) matches,
    required ToolDisplayMode displayMode,
    String? sourceCursor,
  }) => _searchHistory(
    cursor,
    matches: matches,
    displayMode: displayMode,
    sourceCursor: sourceCursor,
  );

  /// Brings a message of a conversation saved on this device into the
  /// transcript: from the server, which knows whether it is still there, or
  /// without a connection from the saved page.
  Future<PromptNavigationOutcome> findSavedMessage(
    String messageKey, {
    required ToolDisplayMode displayMode,
  }) => _findSavedMessage(messageKey, displayMode);

  /// Invalidates navigation without canceling an unrelated physical request.
  void cancelPromptNavigation() => _cancelPromptNavigation();

  /// Whether this attach can page NEWER history (contract revision 28): its
  /// broker offered it on the last history frame and has not refused it.
  bool get canLoadNewerHistory => _canLoadNewerHistory;

  /// The position the reader's page in flight was asked from, or null when no
  /// page is, or when it belongs to a search (which shows its own progress).
  ///
  /// The view shows one page loading in one place: the start of what is
  /// loaded, or the released range this position is an edge of.
  String? get historyPageCursorInFlight =>
      _promptPageReply == null ? _historyPageCursorInFlight : null;

  /// Whether a page request waits for a background read to free the wire. It
  /// has not been sent, so a transcript that is not loading says nothing about
  /// it.
  bool get historyPageRequestWaiting => _historySlotWaiters > 0;

  /// Whether the answer to the latest history page request refused the page
  /// for want of room (see [TranscriptHistoryPageRejection.noRoom]): asking
  /// again from the same page of the transcript gets the same answer. False
  /// from the moment the next request is sent, so a request that fails or
  /// times out never inherits it.
  bool get lastHistoryPageAwaitsReader => _lastHistoryPageAwaitsReader;

  /// Loads one page newer than [cursor] into the gap ending at [until]; see
  /// [TranscriptHistoryNavigation.insertNewerPage].
  Future<bool> loadNewerHistory({
    required String cursor,
    required String until,
    int limit = kTranscriptHistoryPageMessages,
  }) =>
      _loadNewerHistoryCoordinated(cursor: cursor, until: until, limit: limit);

  /// Records the first visible canonical row so active-history eviction keeps
  /// that page plus the recent tail. This is local memory policy only.
  void protectHistoryViewportAnchor(String? stableMessageKey) {
    if (_historyViewportAnchorKey == stableMessageKey) return;
    _historyViewportAnchorKey = stableMessageKey;
  }

  /// The visible rows protected by an outstanding page request.
  Set<String> historyViewportRowKeys = const {};

  /// The most recent reading viewport, including changes between page
  /// requests. Going back to the tail ends this protection for live events
  /// without changing the snapshot a page in flight still needs.
  Set<String> liveHistoryViewportRowKeys = const {};

  /// Whether the transcript shows only what was said (tool calls hidden): a
  /// page taken in then keeps no page it draws nothing of for the reader to
  /// reach (see [transcriptReportDraws]), and the rows it does not draw are
  /// held as shells (see [TranscriptHistoryWindow.prependPage]). This is local
  /// memory policy only; [setHistoryReportView] changes it.
  bool historyReportView = false;

  /// Hides or shows tool calls. Shown again, the rows held as shells reload
  /// whole: the reader's page is replaced by one page asked for at once, and
  /// every other page of shells is released, to reload as the reader reaches
  /// it.
  void setHistoryReportView({required bool reportView}) {
    _cancelPromptNavigation();
    historyReportView = reportView;
    if (reportView) {
      _finishHiddenRowRefresh();
    } else {
      _restoreHiddenRows();
    }
  }

  Future<bool> sendCommand(
    String name, {
    Map<String, dynamic>? args,
    SessionCurrentModel? model,
    String? permissionMode,
  }) => _sendCommandCoordinated(
    name,
    args: args,
    model: model,
    permissionMode: permissionMode,
  );

  Future<bool> sendActionCommand(String name, {Map<String, dynamic>? args}) =>
      _sendActionCommandCoordinated(name, args: args);

  Future<bool> pickAttachments() => _pickAttachmentsCoordinated();

  /// Admits materialized paste/drop files through A1 without sending.
  Future<bool> admitAttachments(List<SessionAttachment> attachments) =>
      _admitAttachmentsCoordinated(attachments);

  void reportAttachmentIntakeFailure() =>
      _reportAttachmentIntakeFailureCoordinated();

  Future<bool> replaceAttachment(String localId) =>
      _replaceAttachmentCoordinated(localId);

  Future<void> removeAttachment(String localId) =>
      _removeAttachmentCoordinated(localId);

  Future<bool> downloadArtifact(SessionArtifactDescriptor descriptor) =>
      _downloadArtifactCoordinated(descriptor);

  Future<SessionArtifactCachedFile?> prepareArtifactPreview(
    SessionArtifactDescriptor descriptor,
  ) => _prepareArtifactPreviewCoordinated(descriptor);

  void recordArtifactPreviewResult(
    SessionArtifactDescriptor descriptor, {
    required bool opened,
    required String message,
  }) => _recordArtifactPreviewResultCoordinated(
    descriptor,
    opened: opened,
    message: message,
  );

  Future<TranscriptExportPreflightResponse?> prepareTranscriptExport() =>
      _prepareTranscriptExportCoordinated();

  Future<bool> exportTranscript({required String nonce}) =>
      _exportTranscriptCoordinated(nonce: nonce);

  Future<bool> renameSession(String title) => _renameSessionCoordinated(title);

  /// Applies a broker-accepted rename made from a tab or roster context menu.
  void acceptRenamedTitle(
    RosterSource source,
    String title, {
    bool pending = false,
  }) {
    if (!_canPublishRenameFor(source)) return;
    final info = state.sessionInfo;
    if (info == null) return;
    state = state.copyWith(
      sessionInfo: SessionInfo.fromJson({
        ...info.toJson(),
        'title': pending ? info.title : title,
        'titlePending': pending ? true : null,
      }),
    );
  }

  /// Accepts visibility without changing the connection or native activity.
  void acceptSessionVisibility(RosterSource source, SessionInfo update) {
    if (!_canPublishRenameFor(source)) return;
    final info = state.sessionInfo;
    if (info == null ||
        info.tool != update.tool ||
        info.id != update.id ||
        (update.appVisibilityRevision ?? -1) <
            (info.appVisibilityRevision ?? -1)) {
      return;
    }
    state = state.copyWith(
      sessionInfo: SessionInfo.fromJson({
        ...info.toJson(),
        'appHidden': update.appHidden,
        'appHiddenByAncestor': update.appHiddenByAncestor,
        'appVisibilityRevision': update.appVisibilityRevision,
      }),
    );
  }

  Future<SessionInfo?> forkSession({String? messageId}) =>
      _forkSessionCoordinated(messageId: messageId);

  Future<SessionInfo?> cloneSession() => _cloneSessionCoordinated();

  Future<bool> sendPermissionDecision({
    required String requestId,
    required String decision,
  }) => _sendPermissionDecisionCoordinated(
    requestId: requestId,
    decision: decision,
  );

  Future<bool> sendQuestionAnswer({
    required String requestId,
    required List<List<String>> answers,
  }) => _sendQuestionAnswerCoordinated(requestId: requestId, answers: answers);

  Future<bool> rejectQuestion(String requestId) =>
      _rejectQuestionCoordinated(requestId);
}
