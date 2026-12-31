// Same-library coordinators intentionally access Notifier-owned state.
// ignore_for_file: invalid_use_of_protected_member
// ignore_for_file: invalid_use_of_visible_for_testing_member
part of '../detail/session_detail_controller.dart';

/// Maximum requests in one explicit prompt search, including smaller retries.
const int kPromptNavigationPageLimit = 20;

/// One search never owns the history slot longer than this deadline.
const Duration kPromptNavigationDeadline = Duration(seconds: 30);

/// Outcome of a bounded search without changing the current viewport.
enum PromptNavigationOutcome {
  /// A matching row is ready to become the reader.
  found,

  /// The search reached the actual beginning without an earlier match.
  start,

  /// A bounded walk can continue from the returned cursor.
  limited,

  /// The request failed; the result separately states whether it is retryable.
  failed,

  /// The reader, source, or connection superseded the intent.
  canceled,
}

/// Result and bounded measurements of one explicit prompt search.
class PromptNavigationResult {
  /// Creates one search result.
  const PromptNavigationResult(
    this.outcome, {
    this.messageKey,
    this.olderCursor,
    this.cursor,
    this.sourceCursor,
    this.requests = 0,
    this.scratchBytes = 0,
    this.retryable = false,
  });

  /// How the search ended.
  final PromptNavigationOutcome outcome;

  /// Canonical matching row to re-center on after adoption.
  final String? messageKey;

  /// Boundary before a matching page, for the next text search.
  final String? olderCursor;

  /// Validated boundary at which Retry or Continue resumes.
  final String? cursor;

  /// Boundary of the original rendered run, retained across Continue/Retry.
  final String? sourceCursor;

  /// Requests sent, including reduced-page retries.
  final int requests;

  /// Largest bounded decoded scratch page observed.
  final int scratchBytes;

  /// Whether retrying this failure can succeed without a source replacement.
  final bool retryable;
}

class _PromptNavigation {
  bool expired = false;
}

extension _SessionDetailPromptNavigation on SessionDetailController {
  void _rememberPromptBoundaries(
    Set<String> destination,
    Iterable<String> cursors,
  ) {
    destination.addAll(cursors);
    while (destination.length > kMaxActiveTranscriptMessages) {
      destination.remove(destination.first);
    }
  }

  Set<String> _visibleNavigationKeys(
    TranscriptHistoryWindow window,
    ToolDisplayMode? displayMode,
  ) {
    final projected = state.copyWith(transcriptWindow: window);
    return {
      for (final segment in projected.transcriptConversationSegments(
        displayMode ?? ToolDisplayMode.responsive,
      ))
        for (final turn in segment.turns) ...[
          if (turn.userMessage case final message?)
            ?stableTranscriptMessageKey(message),
          for (final entry in turn.content)
            if (entry is MessageTranscriptDisplayEntry &&
                (entry.message.type == AgentMessageType.userMessage ||
                    (displayMode != null &&
                        entry.message.type == AgentMessageType.modelOutput)) &&
                (historyReportView || !transcriptRowBodyElided(entry.message)))
              ?stableTranscriptMessageKey(entry.message),
        ],
    };
  }

  void _wakePromptNavigation() {
    final waiting = _promptSlotChanged;
    _promptSlotChanged = null;
    if (waiting != null && !waiting.isCompleted) waiting.complete();
    scheduleMicrotask(() {
      if (_disposed || promptNavigationActive || state.historyPageLoading) {
        return;
      }
      if (_hiddenRowRefresh?.id == null && _hiddenRowRefresh != null) {
        _askHiddenRowRefresh();
      }
      _drainToolSlotReloads();
    });
  }

  void _cancelPromptNavigation() {
    _promptNavigation = null;
    _releasePromptNavigationWait();
  }

  void _releasePromptNavigationWait() {
    // Complete only the current request. Racing each reply against one
    // search-wide future would retain completed reply futures (and all their
    // decoded pages) on that future's listeners until the search ended.
    final reply = _promptPageReply;
    if (reply != null && !reply.isCompleted) reply.complete();
    _wakePromptNavigation();
  }

  bool _handlePromptNavigationReply(WireEvent event) {
    final reply = _promptPageReply;
    if (reply == null) return false;
    if (event is UnknownWireEvent &&
        event.kind == 'history-page' &&
        event.raw['clientMessageId'] != _historyPageRequestId) {
      // An unattributed/old malformed frame cannot settle a newer intent.
      // Its own request still has a bounded timeout.
      return true;
    }
    final matches = switch (event) {
      HistoryPageWireEvent(:final clientMessageId) =>
        clientMessageId == _historyPageRequestId,
      NackWireEvent(:final clientMessageId) =>
        clientMessageId == _historyPageRequestId,
      UnknownWireEvent(:final kind) => kind == 'history-page',
      _ => false,
    };
    if (!matches) return false;
    _promptPageReply = null;
    _clearHistoryPageTracking();
    state = state.copyWith(historyPageLoading: false);
    _wakePromptNavigation();
    if (!reply.isCompleted) reply.complete(event);
    return true;
  }

  Future<PromptNavigationOutcome> _findSavedMessage(
    String messageKey,
    ToolDisplayMode displayMode,
  ) async {
    bool holds(TranscriptHistoryPage page) =>
        page.containsStableKey(messageKey);
    if (state.transcriptWindow.pages.any(holds)) {
      return PromptNavigationOutcome.found;
    }
    final scope = _transcriptScopeKey;
    final archive = ref.read(conversationArchiveProvider);
    if (scope == null || archive == null) return PromptNavigationOutcome.failed;
    final generation = state.transcriptResetGeneration;
    SavedPart? saved;
    var before = const <String>{};
    try {
      saved = await archive.holding(scope, arg, messageKey);
      before = await archive.savedBefore(scope, arg, messageKey, [
        for (final page in state.transcriptWindow.pages)
          for (final message in page.messages)
            ?stableTranscriptMessageKey(message),
      ]);
    } on Object {
      saved = null;
    }
    if (_disposed ||
        generation != state.transcriptResetGeneration ||
        scope != _transcriptScopeKey) {
      return PromptNavigationOutcome.canceled;
    }
    final window = state.transcriptWindow;
    if (window.pages.any(holds)) return PromptNavigationOutcome.found;
    if (saved == null) return PromptNavigationOutcome.failed;
    // The message belongs into the gap before the first page that follows it.
    final newest = window.pages.lastIndexWhere(
      (page) => page.messages.any(
        (message) => before.contains(stableTranscriptMessageKey(message)),
      ),
    );
    final follows = window.pages.indexWhere(
      (page) => page.olderCursor != null,
      newest + 1,
    );
    if (follows < 0) return PromptNavigationOutcome.failed;
    final source = window.pages[follows].olderCursor!;
    if (follows > 0 && window.pages[follows - 1].newerCursor == source) {
      return PromptNavigationOutcome.failed;
    }
    // A saved page that runs into the loaded messages ends where they begin.
    final first = window.pages[follows].messages
        .map(stableTranscriptMessageKey)
        .nonNulls
        .firstOrNull;
    final overlap = first == null
        ? -1
        : saved.rows.indexWhere(
            (message) => stableTranscriptMessageKey(message) == first,
          );
    final from = overlap < 0 ? saved.end : source;
    if (state.connectionStatus == SessionDetailConnectionStatus.connected) {
      Future<PromptNavigationResult> ask(String position) => _searchHistory(
        position,
        matches: (message) => stableTranscriptMessageKey(message) == messageKey,
        displayMode: displayMode,
        sourceCursor: source,
      );
      final answer = await ask(from);
      final outcome = answer.outcome;
      if (outcome == PromptNavigationOutcome.found ||
          outcome == PromptNavigationOutcome.canceled) {
        return outcome;
      }
      if (outcome == PromptNavigationOutcome.failed && !answer.retryable) {
        // Rewritten since it was saved, it may still hold the message.
        if (from == source || !state.historyPagingBlockedAt(from)) {
          return outcome;
        }
        final again = (await ask(source)).outcome;
        return again == PromptNavigationOutcome.found ||
                again == PromptNavigationOutcome.canceled
            ? again
            : PromptNavigationOutcome.failed;
      }
      if (outcome == PromptNavigationOutcome.start) {
        return PromptNavigationOutcome.failed;
      }
      if (_disposed || generation != state.transcriptResetGeneration) {
        return PromptNavigationOutcome.canceled;
      }
    }
    final adopted = state.transcriptWindow.adoptPromptNavigationPage(
      messages: [
        for (final message
            in overlap < 0 ? saved.rows : saved.rows.take(overlap))
          boundTranscriptRow(
            state.transcriptWindow.questionState.restoreMessage(message),
          ),
      ],
      requestedCursor: from,
      olderCursor: saved.older,
      targetKey: messageKey,
      sourceCursor: source,
      crossedPageEnds: const {},
    );
    if (!adopted.accepted ||
        !_visibleNavigationKeys(
          adopted.window,
          displayMode,
        ).contains(messageKey)) {
      return PromptNavigationOutcome.failed;
    }
    state = state.copyWith(
      transcriptWindow: adopted.window,
      historyStartReached:
          saved.older == null &&
          adopted.window.olderHistoryCursor == null &&
          !adopted.window.leadingEdgeReleased,
    );
    return PromptNavigationOutcome.found;
  }

  Future<PromptNavigationResult> _searchHistory(
    String from, {
    bool Function(AgentMessage)? matches,
    ToolDisplayMode? displayMode,
    String? sourceCursor,
  }) async {
    final promptsOnly = matches == null;
    bool candidate(AgentMessage row) =>
        matches?.call(row) ?? row.type == AgentMessageType.userMessage;
    _cancelPromptNavigation();
    final search = _PromptNavigation();
    _promptNavigation = search;
    final timer = Timer(kPromptNavigationDeadline, () {
      if (!identical(_promptNavigation, search)) return;
      search.expired = true;
      _releasePromptNavigationWait();
    });
    var cursor = from;
    var requests = 0;
    var peakBytes = 0;
    var limit = kTranscriptHistoryPageMessages;
    final visited = <String>{};
    final crossedPageEnds = <String>{};
    // Reservation can release an already inspected, empty intervening page.
    // Keep only its cursor link, so proof/refusal still covers the widened
    // boundary afterward; never retain decoded pages on this search's stack.
    final emptyPageLinks = [
      for (final page in state.transcriptWindow.pages)
        if (promptsOnly &&
            !page.headReleased &&
            !page.isResidue &&
            page.olderCursor != null &&
            page.newerCursor != null &&
            !page.messages.any(
              (row) => row.type == AgentMessageType.userMessage,
            ))
          (older: page.olderCursor!, newer: page.newerCursor!),
    ];
    PromptNavigationResult result(
      PromptNavigationOutcome outcome, {
      String? key,
      String? olderCursor,
      bool retryable = false,
    }) {
      final boundaries = {from, sourceCursor ?? from, ...visited, cursor};
      var grew = true;
      while (grew) {
        grew = false;
        for (final link in emptyPageLinks) {
          if (boundaries.contains(link.older) && boundaries.add(link.newer)) {
            grew = true;
          }
        }
      }
      if (promptsOnly && outcome == PromptNavigationOutcome.start) {
        _rememberPromptBoundaries(_promptStartCursors, boundaries);
      } else if (promptsOnly &&
          outcome == PromptNavigationOutcome.failed &&
          !retryable) {
        _rememberPromptBoundaries(_promptFailedCursors, boundaries);
      }
      return PromptNavigationResult(
        outcome,
        messageKey: key,
        olderCursor: olderCursor,
        cursor: cursor,
        sourceCursor: sourceCursor ?? from,
        requests: requests,
        scratchBytes: peakBytes,
        retryable: retryable,
      );
    }

    bool getCanceled() => _disposed || !identical(_promptNavigation, search);
    try {
      while (!getCanceled()) {
        if (promptsOnly && promptStartKnownAt(cursor)) {
          return result(PromptNavigationOutcome.start);
        }
        if (search.expired || requests >= kPromptNavigationPageLimit) {
          return result(PromptNavigationOutcome.limited);
        }
        if (state.connectionStatus != SessionDetailConnectionStatus.connected ||
            state.historyPagingBlockedAt(cursor) ||
            (promptsOnly && promptSearchBlockedAt(cursor)) ||
            !canFindPreviousPrompt) {
          return result(
            PromptNavigationOutcome.failed,
            retryable:
                state.connectionStatus !=
                SessionDetailConnectionStatus.connected,
          );
        }
        if (state.historyPageLoading ||
            _hiddenRowRefresh?.id != null ||
            _toolSlotInFlight != null) {
          final wake = _promptSlotChanged ??= Completer<void>();
          await wake.future;
          continue;
        }
        // Reuse a page supplied by a prefetch already in flight on activation.
        final retained = state.transcriptWindow.pages
            .where(
              (page) =>
                  !page.isTail && !page.isResidue && page.newerCursor == cursor,
            )
            .firstOrNull;
        if (retained != null) {
          final visibleKeys = _visibleNavigationKeys(
            state.transcriptWindow,
            displayMode,
          );
          final match = retained.messages.reversed
              .where(
                (message) =>
                    candidate(message) &&
                    visibleKeys.contains(stableTranscriptMessageKey(message)),
              )
              .firstOrNull;
          final key = match == null ? null : stableTranscriptMessageKey(match);
          if (key != null) {
            if (promptsOnly) _historyViewportAnchorKey = key;
            return result(
              PromptNavigationOutcome.found,
              key: key,
              olderCursor: retained.olderCursor,
            );
          }
          crossedPageEnds.add(cursor);
          final next = retained.olderCursor;
          if (next == null) {
            return result(
              retained.headReleased
                  ? PromptNavigationOutcome.failed
                  : PromptNavigationOutcome.start,
            );
          }
          if (!visited.add(cursor) || visited.contains(next)) {
            return result(PromptNavigationOutcome.failed);
          }
          cursor = next;
          continue;
        }
        // The previous scratch page is out of scope before the next request.
        // Live mutations reserve the same allowance while this reader exists.
        state = state.copyWith(
          transcriptWindow: state.transcriptWindow.reservePromptNavigation(
            preserveMessageKey: _historyViewportAnchorKey,
            inView: historyViewportRowKeys,
          ),
        );
        final reply = Completer<WireEvent?>();
        _promptPageReply = reply;
        final id = _nextHistoryNavigationId();
        _historyPageRequestId = id;
        _historyPageCursorInFlight = cursor;
        _historyPageLimitInFlight = limit;
        _lastHistoryPageAwaitsReader = false;
        _startHistoryPageTimeout(id);
        state = state.copyWith(historyPageLoading: true);
        requests += 1;
        unawaited(
          (_connection! as SessionHistoryConnection)
              .requestHistoryPage(
                cursor: cursor,
                limit: limit,
                clientMessageId: id,
              )
              .catchError((Object _) {
                if (_historyPageRequestId != id) return;
                _clearHistoryPageTracking();
                if (!_disposed) {
                  state = state.copyWith(historyPageLoading: false);
                }
              }),
        );
        final answer = await reply.future;
        if (getCanceled()) return result(PromptNavigationOutcome.canceled);
        if (search.expired) {
          return result(PromptNavigationOutcome.limited);
        }
        if (answer is NackWireEvent) {
          if (answer.code == 'NOT_SUPPORTED') {
            _promptNavigationUnsupported = true;
          } else if (isHistoryCursorRefusalCode(answer.code)) {
            state = state.copyWith(
              historyRefusedCursors: {
                ...state.historyRefusedCursors,
                cursor: answer.code,
              },
            );
          } else if (isTerminalHistoryPageErrorCode(answer.code)) {
            state = state.copyWith(historyPageErrorCode: answer.code);
          }
          return result(
            PromptNavigationOutcome.failed,
            retryable: isTransientHistoryPageErrorCode(answer.code),
          );
        }
        if (answer is! HistoryPageWireEvent || answer.isNewer) {
          return result(
            PromptNavigationOutcome.failed,
            retryable: answer == null,
          );
        }
        if ((!answer.hasMore && !answer.endOfHistory) ||
            (answer.hasMore &&
                (answer.cursor == null ||
                    answer.cursor == cursor ||
                    visited.contains(answer.cursor)))) {
          return result(PromptNavigationOutcome.failed);
        }
        // Restore authority and bound oversized row bodies before retention.
        final page = [
          for (final message in answer.messages)
            boundTranscriptRow(
              state.transcriptWindow.questionState.restoreMessage(message),
            ),
        ];
        final bytes = page.fold<int>(
          0,
          (sum, message) => sum + estimatedAgentMessageDecodedBytes(message),
        );
        if (bytes > kPromptNavigationScratchBytes ||
            page.length > kPromptNavigationScratchRows) {
          if (limit <= 1) return result(PromptNavigationOutcome.failed);
          limit = limit ~/ 2;
          continue;
        }
        if (bytes > peakBytes) peakBytes = bytes;
        for (final match in page.reversed.where(candidate)) {
          final key = stableTranscriptMessageKey(match);
          if (key == null) return result(PromptNavigationOutcome.failed);
          final adopted = state.transcriptWindow.adoptPromptNavigationPage(
            messages: page,
            requestedCursor: cursor,
            olderCursor: answer.hasMore ? answer.cursor : null,
            targetKey: key,
            sourceCursor: sourceCursor ?? from,
            crossedPageEnds: crossedPageEnds,
          );
          if (!adopted.accepted) return result(PromptNavigationOutcome.failed);
          // Optimistic/acknowledged reconciliation and projection can omit a
          // canonical user frame. Never report a destination with no row.
          if (!_visibleNavigationKeys(
            adopted.window,
            displayMode,
          ).contains(key)) {
            continue;
          }
          if (promptsOnly) _historyViewportAnchorKey = key;
          state = state.copyWith(
            transcriptWindow: adopted.window,
            historyStartReached:
                !answer.hasMore &&
                adopted.window.olderHistoryCursor == null &&
                !adopted.window.leadingEdgeReleased,
          );
          return result(
            PromptNavigationOutcome.found,
            key: key,
            olderCursor: answer.hasMore ? answer.cursor : null,
          );
        }
        if (!answer.hasMore) return result(PromptNavigationOutcome.start);
        final scannedKeys = {
          for (final message in page) ?stableTranscriptMessageKey(message),
        };
        for (final held in state.transcriptWindow.pages) {
          if (held.newerCursor != null &&
              held.messages.any(
                (message) =>
                    scannedKeys.contains(stableTranscriptMessageKey(message)),
              )) {
            crossedPageEnds.add(held.newerCursor!);
          }
        }
        final next = answer.cursor;
        if (next == null ||
            next == cursor ||
            !visited.add(cursor) ||
            visited.contains(next)) {
          return result(PromptNavigationOutcome.failed);
        }
        cursor = next;
        // Keep a smaller fitting page size for the rest of this walk instead
        // of redownloading an oversized page at every older boundary.
      }
      return result(PromptNavigationOutcome.canceled);
    } finally {
      timer.cancel();
      if (identical(_promptNavigation, search)) _promptNavigation = null;
      _wakePromptNavigation();
    }
  }
}
