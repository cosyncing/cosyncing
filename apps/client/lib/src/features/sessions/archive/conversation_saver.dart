import 'dart:async';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/sessions/archive/conversation_archive.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_connection.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:flutter/foundation.dart';

/// How one conversation's turn ended.
enum SavingOutcome {
  /// Everything up to the session's last change is on this device.
  complete,

  /// The turn was given up early: the app left, or something else is wanted.
  interrupted,

  /// The server or the store did not take part. Asking at once will not help.
  failed,
}

/// Brings a conversation on this device up to date, page by page.
final class ConversationSaver {
  /// Creates a saver for [archive].
  const ConversationSaver(
    this.archive, {
    this.pageRows = 100,
    this.answerLimit = const Duration(seconds: 20),
    this.shortestRest = const Duration(milliseconds: 50),
  });

  /// Where pages go.
  final ConversationArchive archive;

  /// Messages asked for at once.
  final int pageRows;

  /// How long an answer may take.
  final Duration answerLimit;

  /// Rest between two pages; a slow server gets as long as its last answer
  /// took.
  final Duration shortestRest;

  /// Saves what is missing of [key]: first what is new, then what is older.
  ///
  /// [changedAt] is the session's last change, and [usedAt] orders what goes
  /// first when room is needed. [wanted] is asked before every page. Returns
  /// how the turn ended and how long the server took to begin.
  Future<(SavingOutcome, Duration)> save({
    required String scope,
    required SessionDetailKey key,
    required String title,
    required int changedAt,
    required int usedAt,
    required int largest,
    required SessionDetailConnection Function() connect,
    required bool Function() wanted,
  }) async {
    var run = await archive.find(scope, key);
    if (run != null && run.changedAt == changedAt) {
      await archive.note(
        run.id,
        title: title,
        usedAt: usedAt,
        changedAt: changedAt,
      );
      return (SavingOutcome.complete, Duration.zero);
    }
    if (!wanted()) return (SavingOutcome.interrupted, Duration.zero);
    final line = _HistoryLine(connect(), answerLimit);
    final opening = Stopwatch()..start();
    try {
      final end = await line.open();
      final began = opening.elapsed;
      (SavingOutcome, Duration) ended(SavingOutcome outcome) =>
          (outcome, began);
      if (end == null) return ended(SavingOutcome.failed);

      Future<bool> rest() async {
        final time = line.took > shortestRest ? line.took : shortestRest;
        await Future<void>.delayed(time);
        return wanted();
      }

      // Newer messages first. The newest page is read again while it is
      // short, so that a busy session does not leave hundreds of small ones.
      if (run != null && run.end != end && run.replaceNewest) {
        await archive.dropNewest(run.id);
        run = await archive.find(scope, key);
      }
      while (run != null && run.end != end) {
        if (!wanted()) return ended(SavingOutcome.interrupted);
        final answer = await line.page(run.end, pageRows, until: end);
        if (answer == null) return ended(SavingOutcome.failed);
        final part = answer.part;
        if (part == null) {
          // The server rewrote this conversation: read it from its end.
          await archive.remove(scope, key);
          run = null;
          break;
        }
        if (part.end == run.end ||
            !await archive.join(run.id, part, newer: true)) {
          return ended(SavingOutcome.failed);
        }
        run = await archive.find(scope, key);
        if (run?.end != end && !await rest()) {
          return ended(SavingOutcome.interrupted);
        }
      }
      if (run == null) {
        if (!wanted()) return ended(SavingOutcome.interrupted);
        final part = (await line.page(end, pageRows))?.part;
        if (part == null || part.older == end) {
          return ended(SavingOutcome.failed);
        }
        await archive.start(scope, key, part, title: title, usedAt: usedAt);
        run = await archive.find(scope, key);
      }
      while (run?.older != null && run!.bytes < largest) {
        if (!await rest()) return ended(SavingOutcome.interrupted);
        final part = (await line.page(run.older!, pageRows))?.part;
        if (part == null ||
            part.older == part.end ||
            !await archive.join(run.id, part, newer: false)) {
          return ended(SavingOutcome.failed);
        }
        run = await archive.find(scope, key);
      }
      if (run == null) return ended(SavingOutcome.failed);
      await archive.note(
        run.id,
        title: title,
        usedAt: usedAt,
        changedAt: changedAt,
      );
      return ended(SavingOutcome.complete);
    } finally {
      await line.close();
    }
  }
}

/// Asks one session's connection for pages, one at a time.
final class _HistoryLine {
  _HistoryLine(this._connection, this._limit) {
    _events = _connection.events.listen(_onEvent, onError: (_) => _answer());
    _states = _connection.stateStream.listen((state) {
      if (state != SessionDetailConnectionStatus.connecting &&
          state != SessionDetailConnectionStatus.connected) {
        _answer();
      }
    });
  }

  final SessionDetailConnection _connection;
  final Duration _limit;
  late final StreamSubscription<WireEvent> _events;
  late final StreamSubscription<SessionDetailConnectionStatus> _states;
  Completer<WireEvent?>? _waiting;
  String? _asked;
  int _count = 0;

  /// How long the last answer took.
  Duration took = Duration.zero;

  /// Opens the connection for reading only. The position after the newest
  /// message, or null when this server names none or did not answer.
  Future<String?> open() async {
    _connection.requireReadOnly();
    final first = await _ask(_connection.connect);
    return first is HistoryWireEvent &&
            first.newerHistory &&
            first.messages.isNotEmpty
        ? first.endCursor
        : null;
  }

  /// The page before [cursor], or with [until] the one after it. Null means
  /// no answer; an answer without a page, that the server no longer has this
  /// position.
  Future<({SavedPart? part})?> page(
    String cursor,
    int rows, {
    String? until,
  }) async {
    final connection = _connection;
    final id = _asked = 'archive-${++_count}';
    final answer = await _ask(() async {
      if (until == null) {
        if (connection is! SessionHistoryConnection) return _answer();
        await (connection as SessionHistoryConnection).requestHistoryPage(
          cursor: cursor,
          limit: rows,
          clientMessageId: id,
        );
      } else {
        if (connection is! SessionHistoryNavigationConnection) {
          return _answer();
        }
        await (connection as SessionHistoryNavigationConnection)
            .requestNewerHistoryPage(
              cursor: cursor,
              until: until,
              limit: rows,
              clientMessageId: id,
            );
      }
    });
    if (answer is NackWireEvent) {
      return isHistoryCursorRefusalCode(answer.code) ? (part: null) : null;
    }
    if (answer is! HistoryPageWireEvent ||
        answer.isNewer != (until != null) ||
        answer.cursor == null && (until != null || answer.hasMore)) {
      return null;
    }
    return (
      part: until == null
          ? SavedPart(
              rows: answer.messages,
              end: cursor,
              older: answer.hasMore ? answer.cursor : null,
            )
          : SavedPart(
              rows: answer.messages,
              end: answer.cursor!,
              older: cursor,
            ),
    );
  }

  Future<WireEvent?> _ask(Future<void> Function() send) async {
    final waiting = _waiting = Completer<WireEvent?>();
    final watch = Stopwatch()..start();
    final limit = Timer(_limit, _answer);
    try {
      await send();
      return await waiting.future;
    } on Object catch (error) {
      debugPrint('Saving a conversation: $error');
      return null;
    } finally {
      limit.cancel();
      took = watch.elapsed;
    }
  }

  void _onEvent(WireEvent event) {
    switch (event) {
      case HistoryWireEvent() when _asked == null:
      case ErrorWireEvent() when _asked == null:
      case HistoryPageWireEvent(:final clientMessageId)
          when clientMessageId == _asked:
      case NackWireEvent(:final clientMessageId)
          when _asked == null || clientMessageId == _asked:
        _answer(event);
      case _:
        break;
    }
  }

  void _answer([WireEvent? event]) {
    final waiting = _waiting;
    if (waiting != null && !waiting.isCompleted) waiting.complete(event);
  }

  Future<void> close() async {
    await _events.cancel();
    await _states.cancel();
    await _connection.dispose();
  }
}
