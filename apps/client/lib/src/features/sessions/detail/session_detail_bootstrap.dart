// Same-library coordinators intentionally access Notifier-owned state.
// ignore_for_file: invalid_use_of_protected_member
// ignore_for_file: invalid_use_of_visible_for_testing_member
part of 'session_detail_controller.dart';

/// Max wait for the broker's authoritative session frame after transport open.
final sessionDetailInitialSessionTimeoutProvider = Provider<Duration>(
  (ref) => const Duration(seconds: 20),
);

/// Max wait for the first authoritative history event after the session frame.
///
/// The broker brackets a bounded native history read with source-identity
/// reads. OpenCode-lineage hosts may therefore take a little over ten seconds
/// while remaining inside every server-side deadline. Keep this aligned with
/// the history-page budget so a slow valid history read is not abandoned first.
final sessionDetailInitialHistoryTimeoutProvider = Provider<Duration>(
  (ref) => const Duration(seconds: 20),
);

extension _SessionDetailBootstrap on SessionDetailController {
  Future<void> _attachOnce(
    SessionDetailAttachIntent intent, {
    SessionRouteContinuation? routeContinuation,
  }) {
    final cancellation = _TransportAttachCancellation();
    _transportAttachCancellations.add(cancellation);
    // Capture the endpoint as well as the profile id once per attempt. A
    // re-pointed profile must never consume the previous broker's read.
    final source = RosterSource.of(ref.read(activeBrokerProfileProvider));
    final fence = _cacheWriteFence;
    final readAdmission = source == null
        ? null
        : fence.admitTranscript(
            brokerSourceKey: source.storageKey,
            tool: arg.tool,
            sessionId: arg.sessionId,
          );
    final body = _attachOnceBody(
      intent,
      source: source,
      readAdmission: readAdmission,
      routeContinuation: routeContinuation,
    );
    return cancellation.settle(body).whenComplete(() {
      fence.release(readAdmission);
      _transportAttachCancellations.remove(cancellation);
    });
  }

  Future<void> _attachOnceBody(
    SessionDetailAttachIntent intent, {
    required RosterSource? source,
    required SessionCacheWriteAdmission? readAdmission,
    SessionRouteContinuation? routeContinuation,
  }) async {
    final attempt = ++_bootstrapAttempt;
    _abortBootstrapActionRefresh();
    final actionAbort = Completer<void>();
    _bootstrapActionAbort = actionAbort;
    _cancelInitialHistoryTimeout();
    _initialSessionObservedAttempt = null;
    _initialSessionObservedAt = null;
    final hasVisibleTranscript =
        state.bootstrapState.hasCachedMessages ||
        state.messageEvents.isNotEmpty;
    state = state.copyWith(
      bootstrapState: const SessionDetailBootstrapState()
          .resolvingProfile(
            attempt: attempt,
            hasCachedMessages: hasVisibleTranscript,
          )
          .copyWith(clearFailure: true),
      // Any attach, the user's Attach above all, ends a deliberate Detach.
      detachedByUser: false,
    );

    if (source == null) {
      await _resetConnectionForProfileSwitch();
      if (!_isCurrentBootstrapAttempt(attempt)) return;
      state = state.copyWith(
        connectionStatus: SessionDetailConnectionStatus.disconnected,
        bootstrapState: const SessionDetailBootstrapState().failure(
          attempt: attempt,
          kind: FailureKind.unknown,
          source: SessionDetailBootstrapFailureSource.noProfile,
          hasCachedMessages: hasVisibleTranscript,
        ),
        error: const LocalizedFailure.notice(FailureLead.attachRequiresServer),
        clearSessionInfo: true,
      );
      return;
    }

    final connectedSource = _connectionSource;
    final transcriptScope = _transcriptScopeKey;
    final brokerChanged =
        (connectedSource != null && connectedSource != source) ||
        (transcriptScope != null && transcriptScope != source.storageKey);
    if (brokerChanged) {
      await _resetConnectionForProfileSwitch();
      if (!_isCurrentBootstrapAttempt(attempt)) return;
      _transcriptScopeKey = null;
      // DR1: drafts are profile-scoped; the previous profile's cached row and
      // any pending conflict/surface must never bleed into the new profile.
      _resetLocalDraftForProfileSwitch();
      _releaseStagedAttachments();
      state = SessionDetailState(
        tool: arg.tool,
        sessionId: arg.sessionId,
        bootstrapState: const SessionDetailBootstrapState().resolvingProfile(
          attempt: attempt,
          hasCachedMessages: false,
        ),
      );
    }

    _adoptStagedAttachments(source.storageKey);

    // Local storage and route/credential resolution are independent. Do not
    // publish a snapshot or use its cursor until this attempt owns the source.
    final cached = state.events.isEmpty
        ? _readCachedTranscript(source.storageKey)
        : null;
    Object? clientError;
    final client = await ref.read(brokerClientProvider.future).catchError((
      Object error,
      StackTrace _,
    ) {
      clientError = error;
      return null;
    });

    if (!_isCurrentBootstrapAttempt(attempt) ||
        RosterSource.of(ref.read(activeBrokerProfileProvider)) != source) {
      await _retireBootstrapAfterProfileChange(attempt);
      return;
    }

    if (client == null) {
      await _resetConnectionForProfileSwitch();
      if (!_isCurrentBootstrapAttempt(attempt)) return;
      state = state.copyWith(
        connectionStatus: SessionDetailConnectionStatus.disconnected,
        bootstrapState: const SessionDetailBootstrapState().failure(
          attempt: attempt,
          kind: clientError == null
              ? FailureKind.unknown
              : classifyFailure(clientError!),
          source: SessionDetailBootstrapFailureSource.attach,
          hasCachedMessages: hasVisibleTranscript,
        ),
        error: clientError == null
            ? const LocalizedFailure.notice(FailureLead.attachRequiresServer)
            : LocalizedFailure.from(
                clientError!,
                lead: FailureLead.connectSession,
              ),
        clearSessionInfo: true,
      );
      return;
    }

    state = state.copyWith(
      // Provenance is stamped before anything this broker reports can land, so
      // every later session frame is attributable. Consumers use it to refuse
      // the previous broker's frame during the window between a switch and the
      // reset below completing.
      source: source,
      bootstrapState: state.bootstrapState.hydratingCache(
        attempt: attempt,
        hasCachedMessages: !brokerChanged && hasVisibleTranscript,
      ),
      clearError: true,
      clearTransientRetryStatus: true,
    );

    // The one broker this attach is bound to. Every authoritative status this
    // connection later observes is published against THIS source, so an
    // endpoint edit that keeps the profile id cannot relabel the old broker's
    // frames as the new one's.
    _connectionSource = source;
    final hasCachedMessages = await _hydrateTranscript(
      source.storageKey,
      attempt,
      cached,
      readAdmission!,
    );

    if (!_isCurrentBootstrapAttempt(attempt) ||
        RosterSource.of(ref.read(activeBrokerProfileProvider)) != source) {
      await _retireBootstrapAfterProfileChange(attempt);
      return;
    }

    final existingConnection = _connection;
    Future<List<AgentInfo>>? initialAgentRead;
    if (intent == SessionDetailAttachIntent.backgroundObserve) {
      // Live-only adapters require an explicit foreground join. Retaining a
      // controller and cached transcript must not open a bare socket or grant
      // authority merely because the session remains in the open set.
      await _refreshAgentActions(
        loadAgents: client.listAgents,
        bootstrapAttempt: attempt,
        source: source,
        abort: actionAbort.future,
      );
      if (!_isCurrentBootstrapAttempt(attempt) ||
          RosterSource.of(ref.read(activeBrokerProfileProvider)) != source) {
        return;
      }
      if (state.agentActions?.supportsObserve == false) {
        state = state.copyWith(
          connectionStatus: SessionDetailConnectionStatus.closed,
          bootstrapState: SessionDetailBootstrapState(
            attempt: attempt,
            hasCachedMessages: hasCachedMessages,
          ),
          clearError: true,
        );
        if (identical(_bootstrapActionAbort, actionAbort)) {
          _bootstrapActionAbort = null;
        }
        return;
      }
    }
    final connection = _connection ??=
        ref.read(sessionDetailConnectionFactoryProvider)(
          resolver: client.resolver,
          tool: arg.tool,
          sessionId: arg.sessionId,
        );
    final reconnectCursor = state.historyCursor;
    final historyConnection = connection is SessionHistoryConnection
        ? connection as SessionHistoryConnection
        : null;
    if (existingConnection == null &&
        reconnectCursor != null &&
        historyConnection != null) {
      historyConnection.seedHistoryCursor(reconnectCursor);
    }

    try {
      // The broker's one-shot create instruction wins; otherwise local
      // provenance may authorize an automatic restore. Those are local facts;
      // ownership is decided by the broker's atomic reason-tagged attach.
      // Ordinary foreground joins also honor the authoritative live instruction
      // once its roster row arrives.
      // A background attach asks for no authority, which is NOT the same as
      // being unable to receive any: it still opens a bare socket, and a bare
      // socket is full-authority on some adapters. So the unreadable-mode check
      // applies here too — it is a fact about the session, not about what this
      // attach wanted.
      var attachRequest = routeContinuation != null
          ? _InteractiveAttachRequest(
              mode: routeContinuation.mode,
              reason: routeContinuation.reason,
              readOnly:
                  routeContinuation.readOnly || _rosterAttachModeUnreadable,
            )
          : intent == SessionDetailAttachIntent.backgroundObserve
          ? _InteractiveAttachRequest(readOnly: _rosterAttachModeUnreadable)
          : await _interactiveAttachRequest(source);
      if (!_isCurrentBootstrapAttempt(attempt) ||
          RosterSource.of(ref.read(activeBrokerProfileProvider)) != source) {
        await _retireBootstrapAfterProfileChange(attempt);
        return;
      }

      if (routeContinuation == null &&
          intent == SessionDetailAttachIntent.interactive &&
          attachRequest.mode == null &&
          !attachRequest.readOnly &&
          !ref
              .read(rosterSessionsProvider)
              .any(
                (session) =>
                    session.tool == arg.tool &&
                    session.id == arg.sessionId &&
                    session.attachMode == AttachMode.observe,
              )) {
        // Restored pages can mount before their first authoritative roster row.
        // A live-only adapter must never receive the bare fallback during that
        // window. Learn its capability, then wait for the actual instruction;
        // cached session identity cannot supply mutation authority.
        final agents = client.listAgents();
        initialAgentRead = agents;
        await _refreshAgentActions(
          loadAgents: () => agents,
          bootstrapAttempt: attempt,
          source: source,
          abort: actionAbort.future,
        );
        if (!_isCurrentBootstrapAttempt(attempt) ||
            RosterSource.of(ref.read(activeBrokerProfileProvider)) != source) {
          return;
        }
        if (state.agentActions?.supportsObserve == false) {
          await _waitForLiveOnlyAttachInstruction(actionAbort.future);
          if (!_isCurrentBootstrapAttempt(attempt) ||
              RosterSource.of(ref.read(activeBrokerProfileProvider)) !=
                  source) {
            return;
          }
          attachRequest = await _interactiveAttachRequest(source);
          if (!_isCurrentBootstrapAttempt(attempt) ||
              RosterSource.of(ref.read(activeBrokerProfileProvider)) !=
                  source) {
            return;
          }
        }
      }

      _requestedDriveReason = attachRequest.reason;
      _liveAttachArmed = attachRequest.mode == 'live';
      state = state.copyWith(
        bootstrapState: state.bootstrapState.attachingSocket(
          attempt: attempt,
          hasCachedMessages: hasCachedMessages,
        ),
        driveRestorePhase: attachRequest.reason == null
            ? state.driveRestorePhase
            : SessionDriveRestorePhase.restoring,
        clearDriveRestoreConflict: attachRequest.reason != null,
        clearError: true,
      );
      await _listen(connection, attempt);
      if (!_isCurrentBootstrapAttempt(attempt) ||
          RosterSource.of(ref.read(activeBrokerProfileProvider)) != source) {
        await _retireBootstrapAfterProfileChange(attempt);
        return;
      }

      if (attachRequest.mode != null && routeContinuation == null) {
        // Restoring Drive is the same ownership boundary as an explicit Take
        // over, and an explicit live attach also changes mutation authority.
        // Never let a retryable prompt from the previous owner replay into the
        // new owner (Claude would fork on that first send). Done BEFORE the
        // recheck below so nothing awaits between that check and the dispatch.
        await _retireRetryableOutboxForControlChange();
      }

      // Re-read IMMEDIATELY before dispatch, with NO await between this check,
      // requireReadOnly(), and the attach below.
      //
      // The decision above was taken before `_listen`, and on the restore path
      // before an async provenance lookup. A roster refresh during either
      // window can turn a readable row unreadable, and acting on the stale
      // answer would dispatch live/resume declaring nothing — the exact outcome
      // this path exists to prevent. Fail closed on the LATEST answer. The
      // latch is raised before connecting, never after, so a session this
      // client cannot read never has a mutable socket at all.
      final readOnly = attachRequest.readOnly || _rosterAttachModeUnreadable;
      final attachMode = readOnly ? null : attachRequest.mode;
      final attachReason = readOnly ? null : attachRequest.reason;
      if (readOnly) {
        connection.requireReadOnly();
        // Retract what the pre-recheck decision armed, or the controller keeps
        // waiting for a restore this attach is no longer making.
        _requestedDriveReason = null;
        _liveAttachArmed = false;
        if (state.driveRestorePhase == SessionDriveRestorePhase.restoring) {
          state = state.copyWith(
            driveRestorePhase: SessionDriveRestorePhase.idle,
          );
        }
      }

      if (attachMode != null) {
        await connection.reattach(
          mode: attachMode,
          reason: attachReason,
          ownerRevision: routeContinuation?.ownerRevision,
        );
      } else if (existingConnection != null) {
        // Reset a reused connection to the bare Observe/shared-owner attach.
        // SessionConnection deliberately preserves its mode across network
        // reconnects, so a manual attach must explicitly clear old resume.
        await connection.reattach();
      } else {
        await connection.connect();
      }
      if (!_isCurrentBootstrapAttempt(attempt) ||
          RosterSource.of(ref.read(activeBrokerProfileProvider)) != source) {
        await _retireBootstrapAfterProfileChange(attempt);
        return;
      }
      final establishedIntent = _establishedAttachIntent;
      if (establishedIntent == null || establishedIntent.index < intent.index) {
        _establishedAttachIntent = intent;
      }

      final bootstrapState = state.bootstrapState;
      if (bootstrapState.readiness == SessionDetailBootstrapReadiness.ready) {
        state = state.copyWith(connectionStatus: connection.state);
      } else {
        state = state.copyWith(
          connectionStatus: connection.state,
          bootstrapState: bootstrapState.awaitingInitialHistory(
            attempt: attempt,
            hasCachedMessages: hasCachedMessages,
          ),
        );
        if (_initialSessionObservedAttempt == attempt) {
          _startInitialHistoryTimeout(
            attempt,
            elapsed: DateTime.now().difference(_initialSessionObservedAt!),
          );
        } else {
          _startInitialSessionTimeout(attempt);
        }
      }
      if (intent != SessionDetailAttachIntent.backgroundObserve) {
        // Preserve the post-attachment bootstrap boundary for transcript frames
        // and capability publication. Reuse an early read instead of fetching
        // the registry twice.
        final agents = initialAgentRead;
        await _refreshAgentActions(
          loadAgents: agents == null ? client.listAgents : () => agents,
          bootstrapAttempt: attempt,
          source: source,
          abort: actionAbort.future,
        );
      }
      if (identical(_bootstrapActionAbort, actionAbort)) {
        _bootstrapActionAbort = null;
      }
    } on Object catch (error) {
      if (attempt == _bootstrapAttempt &&
          RosterSource.of(ref.read(activeBrokerProfileProvider)) != source) {
        await _retireBootstrapAfterProfileChange(attempt);
      } else if (_isCurrentBootstrapAttempt(attempt)) {
        _cancelInitialHistoryTimeout();
        state = state.copyWith(
          connectionStatus: SessionDetailConnectionStatus.closed,
          bootstrapState: state.bootstrapState.failure(
            attempt: attempt,
            kind: classifyFailure(error),
            source: SessionDetailBootstrapFailureSource.attach,
            hasCachedMessages: state.bootstrapState.hasCachedMessages,
          ),
          // A transient attach failure ends the bounded Restoring claim but
          // preserves provenance; the next attach re-runs arbitration.
          driveRestorePhase: SessionDriveRestorePhase.idle,
          error: LocalizedFailure.from(error, lead: FailureLead.connectSession),
        );
        _abandonBootstrapConnection(connection, attempt);
      }
    }
  }

  Future<void> _waitForLiveOnlyAttachInstruction(Future<void> abort) async {
    final ready = Completer<void>();
    final subscription = ref.listen<List<SessionInfo>>(
      rosterSessionsProvider,
      (_, sessions) {
        if (!ready.isCompleted &&
            sessions.any(
              (session) =>
                  session.tool == arg.tool &&
                  session.id == arg.sessionId &&
                  (session.attachMode == AttachMode.live ||
                      session.attachMode == AttachMode.unknown),
            )) {
          ready.complete();
        }
      },
      fireImmediately: true,
    );
    try {
      // The shared refresh may coalesce with a startup load or healthy feed.
      // Its return alone does not prove this particular row has arrived.
      unawaited(
        ref
            .read(sessionRosterResumeRefreshProvider)()
            .catchError((Object _) {}),
      );
      await Future.any<void>([
        ready.future,
        abort,
      ]).timeout(ref.read(sessionDetailInitialSessionTimeoutProvider));
    } finally {
      subscription.close();
    }
  }

  bool _isCurrentBootstrapAttempt(int attempt) =>
      !_disposed &&
      attempt == _bootstrapAttempt &&
      _bootstrapAttempt != 0 &&
      state.bootstrapState.attempt == attempt;

  Future<void> _retireBootstrapAfterProfileChange(int attempt) async {
    if (_disposed || attempt != _bootstrapAttempt) return;
    _abortBootstrapActionRefresh(attempt: attempt);
    final reset = _resetConnectionForProfileSwitch();
    _transcriptScopeKey = null;
    _historyViewportAnchorKey = null;
    _establishedAttachIntent = null;
    _releaseStagedAttachments();
    state = SessionDetailState(tool: arg.tool, sessionId: arg.sessionId);
    await reset;
  }

  Future<SessionTranscriptSnapshot?> _readCachedTranscript(
    String brokerProfileId,
  ) async {
    try {
      final clear = _cacheWriteFence.lastClear;
      if (clear != null) await clear;
      if (_disposed) return null;
      final snapshot = await ref
          .read(sessionTranscriptRepositoryProvider)
          .load(brokerProfileId: brokerProfileId, sessionKey: arg);
      if (snapshot != null || _disposed) return snapshot;
      // Never opened on this device, but it may have been saved meanwhile.
      final part = await ref
          .read(conversationArchiveProvider)
          ?.newest(brokerProfileId, arg);
      if (part == null) return null;
      return SessionTranscriptSnapshot(
        brokerProfileId: brokerProfileId,
        sessionKey: arg,
        messages: part.rows,
        olderCursor: part.older,
        hasEarlier: part.older != null,
        updatedAt: ref.read(appClockProvider)(),
      );
    } on Object {
      // The client can fail before the attach ever awaits this read.
      return null;
    }
  }

  Future<bool> _hydrateTranscript(
    String brokerProfileId,
    int attempt,
    Future<SessionTranscriptSnapshot?>? cached,
    SessionCacheWriteAdmission readAdmission,
  ) async {
    if (!_isCurrentBootstrapAttempt(attempt)) return false;
    if (state.events.isNotEmpty) {
      return state.bootstrapState.hasCachedMessages ||
          state.messageEvents.isNotEmpty;
    }
    try {
      final snapshot = await cached;
      if (snapshot == null ||
          !_isCurrentBootstrapAttempt(attempt) ||
          !_cacheWriteFence.claim(readAdmission) ||
          snapshot.brokerProfileId != brokerProfileId ||
          snapshot.sessionKey != arg ||
          _brokerScopeKey != brokerProfileId ||
          RosterSource.of(ref.read(activeBrokerProfileProvider))?.storageKey !=
              brokerProfileId) {
        return false;
      }
      if (state.events.isNotEmpty) {
        return state.bootstrapState.hasCachedMessages ||
            state.messageEvents.isNotEmpty;
      }
      _transcriptScopeKey = brokerProfileId;
      // A snapshot larger than one broker frame cannot resume incrementally:
      // the delta would land on rows whose own boundaries this client never
      // held, so none of them could be released recoverably afterwards. A
      // snapshot released at its head cannot either: nothing it stores
      // reaches the released rows, so an incremental frame could never heal
      // them and the reconnect-required range would survive every reconnect.
      // Without a reconnect cursor the first attach is an authoritative reset
      // that carries those boundaries again.
      final resumable =
          snapshot.messages.length <= kTranscriptHistoryPageMessages &&
          !snapshot.headReleased;
      final history = HistoryWireEvent(
        messages: snapshot.messages,
        reset: true,
        cursor: resumable ? snapshot.cursor : null,
        olderCursor: snapshot.olderCursor,
        hasEarlier: snapshot.hasEarlier,
        gap: snapshot.gap,
        truncated: snapshot.truncation,
      );
      final transcriptWindow = TranscriptHistoryWindow.fromHistory(
        history,
        headReleased: snapshot.headReleased,
      );
      state = state.copyWith(
        // A live-only session can still be waiting for its roster instruction.
        // Let the reader see the saved tail while that decision is pending.
        bootstrapState: state.bootstrapState.copyWith(
          hasCachedMessages: snapshot.messages.isNotEmpty,
        ),
        events: appendSessionDetailEventLog(const [], history),
        transcriptWindow: transcriptWindow,
        // Hydrating the durable snapshot replaces the transcript just like a
        // broker replay does; keep the local replacement generation in step.
        transcriptResetGeneration: state.transcriptResetGeneration + 1,
        // Same rule as the controller's reset fold: a snapshot over the
        // count/byte budget evicts its own prefix during the build, and an
        // evicted head cannot support the start-of-session claim.
        historyStartReached:
            !snapshot.hasEarlier &&
            snapshot.truncation == null &&
            transcriptWindow.olderHistoryCursor == null &&
            !transcriptWindow.leadingEdgeReleased,
      );
      return snapshot.messages.isNotEmpty;
    } on Object {
      // A corrupt/unavailable cache must never block a fresh broker attach.
      return false;
    }
  }

  void _advanceBootstrapStateForHistoryEvent(
    WireEvent event,
    int attempt,
  ) {
    final bootstrapState = state.bootstrapState;
    final acceptsInitialHistory =
        bootstrapState.readiness ==
            SessionDetailBootstrapReadiness.attachingSocket ||
        bootstrapState.isWaitingForInitialHistory;
    if (attempt != bootstrapState.attempt ||
        !acceptsInitialHistory ||
        !_isCurrentBootstrapAttempt(attempt)) {
      return;
    }

    if (event is SessionWireEvent) {
      if (_initialSessionObservedAttempt != attempt) {
        _initialSessionObservedAttempt = attempt;
        _initialSessionObservedAt = DateTime.now();
        if (bootstrapState.isWaitingForInitialHistory) {
          _startInitialHistoryTimeout(attempt);
        }
      }
      return;
    }
    if (event is! HistoryWireEvent) return;

    _cancelInitialHistoryTimeout();
    final hasVisibleMessages = event.reset
        ? event.messages.isNotEmpty
        : bootstrapState.hasCachedMessages ||
              state.messageEvents.isNotEmpty ||
              event.messages.isNotEmpty;
    state = state.copyWith(
      bootstrapState: bootstrapState.ready(
        attempt: attempt,
        hasCachedMessages: hasVisibleMessages,
      ),
      clearError: true,
    );
  }

  void _startInitialSessionTimeout(int attempt) {
    _initialHistoryTimeout?.cancel();
    final timeout = ref.read(sessionDetailInitialSessionTimeoutProvider);
    _initialHistoryTimeout = Timer(
      timeout,
      () => _onInitialSessionTimeout(attempt),
    );
  }

  void _startInitialHistoryTimeout(
    int attempt, {
    Duration elapsed = Duration.zero,
  }) {
    _initialHistoryTimeout?.cancel();
    final timeout = ref.read(sessionDetailInitialHistoryTimeoutProvider);
    final remaining = timeout - elapsed;
    if (remaining <= Duration.zero) {
      _initialHistoryTimeout = null;
      _onInitialHistoryTimeout(attempt);
      return;
    }
    _initialHistoryTimeout = Timer(
      remaining,
      () => _onInitialHistoryTimeout(attempt),
    );
  }

  void _cancelInitialHistoryTimeout() {
    _initialHistoryTimeout?.cancel();
    _initialHistoryTimeout = null;
  }

  void _onInitialHistoryTimeout(int attempt) {
    final bootstrapState = state.bootstrapState;
    if (attempt != bootstrapState.attempt ||
        bootstrapState.readiness !=
            SessionDetailBootstrapReadiness.awaitingInitialHistory ||
        !_isCurrentBootstrapAttempt(attempt)) {
      return;
    }

    state = state.copyWith(
      connectionStatus: SessionDetailConnectionStatus.closed,
      bootstrapState: bootstrapState.failure(
        attempt: attempt,
        kind: FailureKind.offline,
        source: SessionDetailBootstrapFailureSource.historyTimeout,
        hasCachedMessages: bootstrapState.hasCachedMessages,
        timeout: true,
      ),
      // The attach/history deadline is also the bound on the temporary
      // Restoring Drive claim. Keep provenance for retry, but never leave a
      // disconnected page claiming that arbitration is still in flight.
      driveRestorePhase: SessionDriveRestorePhase.idle,
    );
    _requestedDriveReason = null;
    _liveAttachArmed = false;
    _cancelInitialHistoryTimeout();
    _abortBootstrapActionRefresh(attempt: attempt);
    final connection = _connection;
    if (connection != null) {
      connection.disarmDriveAuthority();
      _abandonBootstrapConnection(connection, attempt);
    }
  }

  void _onInitialSessionTimeout(int attempt) {
    final bootstrapState = state.bootstrapState;
    if (attempt != bootstrapState.attempt ||
        bootstrapState.readiness !=
            SessionDetailBootstrapReadiness.awaitingInitialHistory ||
        _initialSessionObservedAttempt == attempt ||
        !_isCurrentBootstrapAttempt(attempt)) {
      return;
    }

    state = state.copyWith(
      connectionStatus: SessionDetailConnectionStatus.closed,
      bootstrapState: bootstrapState.failure(
        attempt: attempt,
        kind: FailureKind.offline,
        source: SessionDetailBootstrapFailureSource.attach,
        hasCachedMessages: bootstrapState.hasCachedMessages,
      ),
      driveRestorePhase: SessionDriveRestorePhase.idle,
    );
    _requestedDriveReason = null;
    _liveAttachArmed = false;
    _cancelInitialHistoryTimeout();
    _abortBootstrapActionRefresh(attempt: attempt);
    final connection = _connection;
    if (connection != null) {
      connection.disarmDriveAuthority();
      _abandonBootstrapConnection(connection, attempt);
    }
  }

  void _abandonBootstrapConnection(
    SessionDetailConnection connection,
    int attempt,
  ) {
    if (attempt != _bootstrapAttempt || !identical(_connection, connection)) {
      return;
    }
    final stateSub = _stateSub;
    final eventSub = _eventSub;
    _stateSub = null;
    _eventSub = null;
    _connection = null;
    _establishedAttachIntent = null;
    // The abandoned socket's hello no longer describes anything: the next
    // handshake has to negotiate the draft capability from scratch.
    _forgetNegotiatedContract();
    unawaited(
      _disposeAbandonedBootstrapConnection(
        connection,
        stateSub,
        eventSub,
      ),
    );
  }

  Future<void> _disposeAbandonedBootstrapConnection(
    SessionDetailConnection connection,
    StreamSubscription<SessionDetailConnectionStatus>? stateSub,
    StreamSubscription<WireEvent>? eventSub,
  ) async {
    try {
      await stateSub?.cancel();
      await eventSub?.cancel();
      await connection.dispose();
    } on Object {
      // Cleanup must not replace the modeled timeout/failure state.
    }
  }

  void _stopBootstrapForManualDisconnect() {
    _cancelInitialHistoryTimeout();
    _abortBootstrapActionRefresh();
    _bootstrapAttempt++;
    state = state.copyWith(
      bootstrapState: SessionDetailBootstrapState(
        hasCachedMessages:
            state.bootstrapState.hasCachedMessages ||
            state.messageEvents.isNotEmpty,
      ),
    );
  }
}

final class _TransportAttachCancellation {
  final Completer<void> _requested = Completer<void>();
  final Completer<void> _completed = Completer<void>();

  void request() {
    if (!_requested.isCompleted) _requested.complete();
  }

  void complete() {
    if (!_completed.isCompleted) _completed.complete();
  }

  Future<void> settle(Future<void> body) async {
    final bodyOutcome = body.then<_TransportAttachOutcome>(
      (_) => const _TransportAttachOutcome.body(),
      onError: _TransportAttachOutcome.error,
    );
    final first = await Future.any<_TransportAttachOutcome>([
      bodyOutcome,
      _requested.future.then(
        (_) => const _TransportAttachOutcome.cancellation(),
      ),
    ]);
    if (first.cancelled || _requested.isCompleted) {
      await _completed.future;
      return;
    }
    if (first.error case final error?) {
      Error.throwWithStackTrace(error, first.stackTrace!);
    }
  }
}

final class _TransportAttachOutcome {
  const _TransportAttachOutcome.body()
    : cancelled = false,
      error = null,
      stackTrace = null;

  const _TransportAttachOutcome.cancellation()
    : cancelled = true,
      error = null,
      stackTrace = null;

  const _TransportAttachOutcome.error(this.error, this.stackTrace)
    : cancelled = false;

  final bool cancelled;
  final Object? error;
  final StackTrace? stackTrace;
}
