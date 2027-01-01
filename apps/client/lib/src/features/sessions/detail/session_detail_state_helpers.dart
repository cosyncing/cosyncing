// Same-library coordinators intentionally access Notifier-owned state.
// ignore_for_file: invalid_use_of_protected_member
// ignore_for_file: invalid_use_of_visible_for_testing_member
part of 'session_detail_controller.dart';

/// Prefix of [_SessionDetailStateHelpers._nextHistoryNavigationId] ids.
const String _historyNavigationIdPrefix = 'ch.';

/// Whether [clientMessageId] names a history read this client asked for.
bool _isHistoryNavigationId(String? clientMessageId) =>
    clientMessageId != null &&
    clientMessageId.startsWith(_historyNavigationIdPrefix);

extension _SessionDetailStateHelpers on SessionDetailController {
  SessionCurrentModel? _decodeModel(Object? value) {
    if (value is! Map) {
      return null;
    }
    try {
      return SessionCurrentModel.fromJson(value.cast<String, dynamic>());
    } on Object {
      return null;
    }
  }

  String _nextClientMessageId() {
    final now = DateTime.now().microsecondsSinceEpoch.toRadixString(36);
    final sequence = (_clientMessageCounter++).toRadixString(36);
    return 'ca.$now.$sequence';
  }

  /// A request id for reading history (a page either way, or a boundary
  /// refresh), in its own namespace: a refusal of one is the reader's
  /// navigation, never a failed send, however late it arrives.
  String _nextHistoryNavigationId() {
    final now = DateTime.now().microsecondsSinceEpoch.toRadixString(36);
    final sequence = (_clientMessageCounter++).toRadixString(36);
    return '$_historyNavigationIdPrefix$now.$sequence';
  }

  void _removeOptimisticPrompt(String clientMessageId) {
    state = state.copyWith(
      optimisticPrompts: state.optimisticPrompts
          .where((prompt) => prompt.clientMessageId != clientMessageId)
          .toList(growable: false),
    );
  }

  ({List<SessionOptimisticPrompt> prompts, Map<String, String> clientKeys})
  _optimisticPromptsAfterEvent(
    List<SessionOptimisticPrompt> current,
    Map<String, String> currentClientKeys,
    WireEvent event,
    TranscriptHistoryWindow window, {
    required bool authoritativeDelta,
  }) {
    if (event case MessageWireEvent(:final message)) {
      if (message.type == AgentMessageType.historyReset) {
        return (prompts: const [], clientKeys: const {});
      }
      // Neither streamed text nor status readings can claim a prompt.
      if (message.type == AgentMessageType.runSummary) {
        return (
          prompts: _advanceQueuedPrompts(current, message),
          clientKeys: currentClientKeys,
        );
      }
      if ((current.isEmpty && !message.userMessageQueued) ||
          (message.type != AgentMessageType.userMessage &&
              message.eventName != kSteeringMessageEvent)) {
        return (prompts: current, clientKeys: currentClientKeys);
      }
    } else if (current.isEmpty &&
        !(event is HistoryWireEvent &&
            ((event.reset && currentClientKeys.isNotEmpty) ||
                event.messages.any((row) => row.userMessageQueued)))) {
      return (prompts: current, clientKeys: currentClientKeys);
    }
    if (event case AckWireEvent(
      ackKind: 'client-message',
      :final clientMessageId?,
      pending: false,
      :final duplicate,
    )) {
      return (
        prompts: [
          for (final prompt in current)
            if (prompt.clientMessageId != clientMessageId)
              prompt
            else if (prompt.acceptedByBroker(again: duplicate) case final held
                when !held.isOutOfWindow)
              held,
        ],
        clientKeys: currentClientKeys,
      );
    }
    // Copy-on-write recorder for legacy (unstamped) deliveries, bounded and
    // insertion-ordered so display identity survives holder retirement.
    Map<String, String>? updatedKeys;
    void recordLegacyDelivery(String echoKey, String clientMessageId) {
      final map = (updatedKeys ??= Map.of(currentClientKeys))
        ..remove(echoKey)
        ..[echoKey] = clientMessageId;
      while (map.length > kMaxRetainedTranscriptClientKeys) {
        map.remove(map.keys.first);
      }
    }

    switch (event) {
      case MessageWireEvent(:final message):
        var reconciled = _reconcileOptimisticEchoes(
          current,
          [message],
          recordLegacyDelivery,
        );
        if (message.userMessageQueued) {
          final key = stableTranscriptMessageKey(message);
          final run = state.runningTranscriptKey;
          if (run != null &&
              key != null &&
              !reconciled.any((p) => p.echoKey == key) &&
              !state.canonicalTranscriptMessages.any(
                (row) => stableTranscriptMessageKey(row) == key,
              )) {
            reconciled = [
              ...reconciled,
              SessionOptimisticPrompt.observedQueue(
                key: key,
                anchorMessageKey: state.transcriptAnchorKey,
                priorRun: SessionPromptRun(run),
              ),
            ];
          }
        }
        return (
          prompts: reconciled,
          clientKeys: updatedKeys ?? currentClientKeys,
        );
      case HistoryWireEvent(:final messages, :final reset):
        late final rows = window.transcriptMessages;
        var reconciled = current.isEmpty
            ? current
            : _reconcileOptimisticEchoes(
                current,
                messages,
                recordLegacyDelivery,
                history: rows,
              );
        // Even an older snapshot may deliver a previously unseen echo.
        // Its run summaries cannot supersede newer live work.
        if (!reset && !authoritativeDelta) {
          return (
            prompts: reconciled,
            clientKeys: updatedKeys ?? currentClientKeys,
          );
        }
        final summaries = messages.where(
          (row) => row.type == AgentMessageType.runSummary,
        );
        // A reset may contain many old turns. Only the last open run can
        // be an alias for work still in flight on the previous connection.
        final latest = summaries.lastOrNull;
        final openKey = latest?.raw['status'] == 'running'
            ? stableTranscriptMessageKey(latest!)
            : null;
        if (reconciled.any((p) => p.priorRun != null)) {
          for (final summary in summaries) {
            reconciled = _advanceQueuedPrompts(
              reconciled,
              summary,
              history: rows,
              latest: identical(summary, latest),
              attaching: event.clientMessageId == null,
            );
          }
        }
        if (openKey != null) {
          // A long history may contain many undelivered queues. Collect
          // only the newest missing keys before allocating any holders.
          final held = {
            for (final prompt in reconciled)
              if (prompt.echoKey case final String key) key: prompt,
          };
          var remaining = kMaxDeliveredOptimisticHolders;
          SessionOptimisticPrompt? following;
          final missing = <({String key, SessionOptimisticPrompt? before})>[];
          for (final row in rows.reversed) {
            if (!row.userMessageQueued) continue;
            final key = stableTranscriptMessageKey(row);
            if (key == null) continue;
            final existing = held[key];
            if (existing == null) {
              missing.add((key: key, before: following));
            } else {
              following = existing;
              if (existing.isLocal || existing.isDelivered) continue;
            }
            // Count the queues already tracked too. Replaying the same
            // frame must not displace them with progressively older rows.
            remaining--;
            if (remaining == 0) break;
          }
          if (missing.isNotEmpty) {
            final anchor = latestTranscriptAnchorKey(rows, skipQueued: true);
            // A withdrawal can bring an older queue back inside the cap.
            // Insert it before its next retained neighbour in replay order.
            reconciled = [...reconciled];
            for (final (:key, :before) in missing.reversed) {
              reconciled.insert(
                before == null ? reconciled.length : reconciled.indexOf(before),
                SessionOptimisticPrompt.observedQueue(
                  key: key,
                  anchorMessageKey: anchor,
                  priorRun: SessionPromptRun(openKey),
                ),
              );
            }
          }
        }
        if (!reset) {
          return (
            prompts: reconciled,
            clientKeys: updatedKeys ?? currentClientKeys,
          );
        }
        // Replay owns the order of delivered rows except for an early
        // delivery while the preceding turn is still open. Keep pending
        // sends visible even if their provisional echoes replay separately.
        final replayKeys = <String>{
          for (final message in messages)
            if (stableTranscriptMessageKey(message) case final String key) key,
        };
        final keys = updatedKeys ?? currentClientKeys;
        late final tailKey = latestTranscriptAnchorKey(
          rows,
          skipQueued: true,
          excluding: {
            for (final prompt in reconciled)
              if (prompt.awaitingTurnEnd) ?prompt.echoKey,
          },
        );
        bool keep(SessionOptimisticPrompt prompt) {
          final present = replayKeys.contains(prompt.echoKey);
          if (!prompt.isDelivered) {
            return (prompt.isLocal && !prompt.isOutOfWindow) || present;
          }
          return present &&
              openKey != null &&
              prompt.awaitingTurnEnd &&
              prompt.priorRun!.matches(openKey);
        }

        return (
          prompts: List.unmodifiable([
            for (final prompt in reconciled.map(
              (prompt) => prompt.replayedWith(
                messages,
                hasEarlier: event.hasEarlier || event.olderCursor != null,
              ),
            ))
              if (keep(prompt)) prompt.reAnchoredTo(tailKey),
          ]),
          clientKeys: {
            for (final entry in keys.entries)
              if (replayKeys.contains(entry.key)) entry.key: entry.value,
          },
        );
      case _:
        return (prompts: current, clientKeys: currentClientKeys);
    }
  }

  // Claude can echo a queue before the previous result or after its own
  // answer. Freeze the boundary at the previous terminal in either case.
  List<SessionOptimisticPrompt> _advanceQueuedPrompts(
    List<SessionOptimisticPrompt> current,
    AgentMessage summary, {
    List<AgentMessage>? history,
    bool latest = true,
    bool attaching = false,
  }) {
    if (!current.any((prompt) => prompt.priorRun != null)) {
      return current;
    }
    final key = stableTranscriptMessageKey(summary);
    if (key == null) return current;
    final status = summary.raw['status'];
    final owner = summary.raw['userMessageKey'];
    final ownerKey = owner == null ? null : 'user-message:key:$owner';
    if (status == 'running') {
      if (!latest || current.every((p) => p.priorRun?.matches(key) ?? true)) {
        return current;
      }
      SessionOptimisticPrompt start(SessionOptimisticPrompt prompt) {
        final run = prompt.priorRun;
        if (run == null || run.matches(key)) return prompt;
        final ownsRun = ownerKey != null && ownerKey == prompt.echoKey;
        if (!run.closed && !ownsRun) {
          return prompt.reAnchoredTo(
            prompt.anchorMessageKey,
            run: SessionPromptRun(run.key, alias: key),
          );
        }
        // The first queued prompt owns the next run. The remaining
        // prompts must wait for that run's output as well.
        return prompt.reAnchoredTo(
          prompt.anchorMessageKey,
          run: SessionPromptRun(key),
          clearRun: ownsRun || !run.hasEarlierPrompt,
        );
      }

      return current.map(start).toList();
    }
    if (status != 'done' && status != 'error' && status != 'cancelled') {
      return current;
    }
    final rows = history ?? state.canonicalTranscriptMessages;
    late final echoKeys = {
      for (final p in current)
        if (p.priorRun != null) ?p.echoKey,
    };
    late final tailKey = latestTranscriptAnchorKey(
      rows,
      skipQueued: true,
      excluding: echoKeys,
    );
    // A live Drive result has no native owner. It can close a replayed
    // turn even if this connection never saw the corresponding live start.
    final liveResult =
        history == null &&
        owner == null &&
        summary.raw['origin'] != 'background' &&
        !rows.any((row) => stableTranscriptMessageKey(row) == key);
    // Drive can finish while disconnected. Its last native terminal on
    // attach closes the outstanding live run even if the keys differ.
    // A partial refresh, older summary or background result cannot do so.
    final attachResult =
        attaching && latest && summary.raw['origin'] != 'background';
    var earlier = false;
    var next = current;
    for (var i = 0; i < current.length; i++) {
      final prompt = current[i];
      final run = prompt.priorRun;
      if (run == null ||
          (!run.matches(key) &&
              (run.closed || !(liveResult || attachResult))) ||
          (run.closed && prompt.isDelivered)) {
        continue;
      }
      // When history also covers delivery, its following content belongs
      // to the next prompt. Live early echoes, in contrast, may still be
      // followed by output from the closing run.
      final before = history != null && prompt.isDelivered
          ? history.indexWhere(
              (row) => stableTranscriptMessageKey(row) == prompt.echoKey,
            )
          : -1;
      final anchor = before < 0
          ? tailKey
          : latestTranscriptAnchorKey(
              rows.sublist(0, before),
              skipQueued: true,
              excluding: echoKeys,
            );
      if (identical(next, current)) next = [...current];
      next[i] = prompt.reAnchoredTo(
        anchor,
        run: SessionPromptRun(
          run.key,
          alias: run.matches(key) ? run.alias : key,
          closed: true,
          hasEarlierPrompt: run.closed ? run.hasEarlierPrompt : earlier,
        ),
      );
      earlier = true;
    }
    return next;
  }

  /// Matches queue acknowledgements and delivered messages separately.
  ///
  /// Correlation is by `clientKey` — the broker-controlled app-send token the
  /// adapters stamp on the exact echo — never by comparing text between two
  /// arbitrary messages. The narrow legacy fallback below exists only for an
  /// unstamped echo meeting a pending local send, and claims at most the
  /// oldest matching row. A stamped echo that matches no local row (another
  /// client's send) claims nothing.
  ///
  /// A matched row becomes a position holder for its echo instead of being
  /// removed: the projection renders the canonical echo at the row's anchored
  /// boundary, so an echo arriving after its own answer cannot display behind
  /// it. A keyless legacy echo cannot be held that way; its row is removed and
  /// the echo renders at its arrival position.
  List<SessionOptimisticPrompt> _reconcileOptimisticEchoes(
    List<SessionOptimisticPrompt> current,
    List<AgentMessage> messages,
    void Function(String echoKey, String clientMessageId) onLegacyDelivery, {
    List<AgentMessage>? history,
  }) {
    if (current.isEmpty) return current;
    var reconciled = current;
    // A legacy steering row has only its words to correlate by, so a
    // replay of one the transcript already carries has to be recognised by its
    // key, even after the holder it claimed has retired. The controller
    // has not published its new window yet, so state holds the prior rows.
    Set<String>? priorKeys;
    final steersInFrame = <String>{};
    final usersInFrame = <String>{};
    bool transcriptHolds(String key) => (priorKeys ??= {
      for (final prior in state.canonicalTranscriptMessages)
        if (stableTranscriptMessageKey(prior) case final String priorKey)
          priorKey,
    }).contains(key);
    for (final message in messages) {
      // A steer has no user-message echo to converge into. The mod writes it
      // into the session's own transcript as an isMeta row, and the adapter
      // maps that row to a named steering event, so THIS is the delivery a
      // steered bubble has to reconcile against. Without the branch the bubble
      // sat pending for the rest of the session under a steering row that said
      // the same thing, which reads as a send that never went out.
      final steered = message.steeringMessage;
      final steeringId = message.userMessageSteeringId;
      if (steered != null || steeringId != null) {
        final echoKey = stableTranscriptMessageKey(message);
        final payload = message.raw['payload'];
        final clientKey = payload is Map
            ? payload['clientKey']
            : message.userMessageClientKey;
        final queuedKey = message.userMessageKey == null
            ? null
            : 'user-message:key:${message.userMessageKey}';
        // Never pin a confirmed steer to the send slot. Its native position
        // belongs between the work already done and the following response.
        final claimed =
            queuedKey != null &&
            (transcriptHolds(queuedKey) ||
                reconciled.any((p) => p.echoKey == queuedKey));
        if (echoKey != null) {
          final first = steersInFrame.add(echoKey);
          if (clientKey == null && (!first || transcriptHolds(echoKey))) {
            continue;
          }
        }
        final index = reconciled.indexWhere((prompt) {
          if (claimed && prompt.echoKey == queuedKey) return true;
          if (clientKey != null) return prompt.clientMessageId == clientKey;
          if (claimed) return false;
          return !prompt.isDelivered &&
              prompt.text == (steered?.text ?? message.raw['text']);
        });
        if (index < 0) continue;
        if (steeringId != null &&
            echoKey != null &&
            reconciled[index].isLocal) {
          onLegacyDelivery(echoKey, reconciled[index].clientMessageId);
        }
        reconciled = [...reconciled]..removeAt(index);
        continue;
      }
      if (message.type != AgentMessageType.userMessage) continue;
      final echoKey = stableTranscriptMessageKey(message);
      final clientKey = message.userMessageClientKey;
      final first = echoKey == null || usersInFrame.add(echoKey);
      // An exact queue binding wins even when the delivery has no client
      // stamp. Otherwise a held/replayed row must never claim a new send.
      var index = echoKey == null
          ? -1
          : reconciled.indexWhere((p) => p.echoKey == echoKey);
      if (index >= 0) {
        if (reconciled[index].isDelivered) continue;
        // The queue overlay can be restated after a reset's durable frame.
        if (message.userMessageQueued &&
            echoKey != null &&
            !transcriptHolds(echoKey)) {
          reconciled = [...reconciled];
          reconciled[index] = reconciled[index].reAnchoredTo(
            latestTranscriptAnchorKey(
              state.canonicalTranscriptMessages,
              skipQueued: true,
            ),
          );
        }
      } else if (clientKey != null) {
        index = reconciled.indexWhere(
          (prompt) =>
              !prompt.isDelivered && prompt.clientMessageId == clientKey,
        );
      } else {
        if (!first ||
            (echoKey != null &&
                (transcriptHolds(echoKey) ||
                    state.transcriptClientKeys.containsKey(echoKey)))) {
          continue;
        }
        final rawText = message.raw['text'];
        if (rawText is! String) continue;
        index = reconciled.indexWhere(
          (prompt) =>
              prompt.echoKey == null &&
              (rawText == prompt.text ||
                  rawText.startsWith('${prompt.text}\n')) &&
              (history == null || prompt.followsBoundary(history, message)),
        );
      }
      if (index < 0) continue;
      if (clientKey == null && echoKey != null && reconciled[index].isLocal) {
        // The association exists only in this reconcile; record it so the
        // canonical row keeps its display identity after the holder retires.
        onLegacyDelivery(echoKey, reconciled[index].clientMessageId);
      }
      reconciled = [
        for (var i = 0; i < reconciled.length; i++)
          if (i != index)
            reconciled[i]
          else if (echoKey != null)
            reconciled[i].matchedBy(
              echoKey,
              waiting: message.userMessageQueued,
              runningKey: message.userMessageQueued
                  ? state.runningTranscriptKey
                  : null,
            ),
      ];
    }
    return reconciled;
  }

  bool _eventCompletesCommandProgress(WireEvent event) {
    if (state.commandProgress == null) return false;
    return switch (event) {
      ErrorWireEvent() || EndedWireEvent() => true,
      HistoryWireEvent(reset: true) => true,
      MessageWireEvent(:final message) =>
        message.type == AgentMessageType.historyReset ||
            message.type == AgentMessageType.error,
      _ => false,
    };
  }

  void _startCommandProgress(String name) {
    _commandProgressTimer?.cancel();
    final progress = SessionCommandProgress(
      name: name,
      startedAt: DateTime.now().millisecondsSinceEpoch,
    );
    state = state.copyWith(commandProgress: progress);
    _commandProgressTimer = Timer(const Duration(minutes: 5), () {
      _commandProgressTimer = null;
      if (state.commandProgress?.startedAt == progress.startedAt) {
        state = state.copyWith(clearCommandProgress: true);
      }
    });
  }

  void _clearCommandProgress() {
    _commandProgressTimer?.cancel();
    _commandProgressTimer = null;
    state = state.copyWith(clearCommandProgress: true);
  }

  List<List<String>> _decodeAnswers(Object? raw) {
    if (raw is! List) {
      return const [];
    }
    return [
      for (final answer in raw)
        if (answer is List)
          [
            for (final item in answer)
              if (item is String) item,
          ],
    ];
  }
}

// A failed registry read disables actions without forgetting a learned
// foreground-only transport restriction. A source change resets detail state.
SessionAgentActions _unavailableAgentActions({bool? supportsObserve}) =>
    SessionAgentActions(
      canRenameNative: false,
      canFork: false,
      canClone: false,
      canTranscriptExport: false,
      canAttachFiles: false,
      loaded: false,
      supportsObserve: supportsObserve == false ? false : null,
    );
