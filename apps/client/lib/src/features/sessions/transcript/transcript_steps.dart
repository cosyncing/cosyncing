/// Folds an agent's finished calls into one line.
///
/// Pure display policy over the rows a turn already has. The canonical message
/// list and the rows themselves are untouched, so opening a fold shows exactly
/// what it hid.
///
/// Governing doc: `docs/architecture/client-ui.md`.
library;

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/session_transcript_display.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/tool_row_presentation.dart';

/// Folds each run of two or more finished calls in [entries] into one
/// [StepsTranscriptDisplayEntry], with the thinking between them.
///
/// [entries] is one turn, after its history pages were joined, so a page
/// boundary never splits a run.
///
/// These keep their own row and end a run:
///
/// * a call that failed or was stopped, so a problem is never behind a tap;
/// * a message to another session or agent;
/// * a call or a thought at the end of the turn that is still going, which is
///   what the agent is doing now;
/// * every row that is no call: replies, requests, files, notices, errors.
///
/// A script's row is left out when a call it made has one.
List<SessionTranscriptDisplayEntry> foldTranscriptSteps(
  List<SessionTranscriptDisplayEntry> entries,
) {
  final rows = _withoutScriptsThatShowTheirCalls(entries);
  // What the agent is doing now: calls and thinking after the last row that
  // is neither. A call without a result before that is not still running; its
  // result was lost.
  var tail = rows.length;
  while (tail > 0 && _isStep(rows[tail - 1])) {
    tail -= 1;
  }

  final folded = <SessionTranscriptDisplayEntry>[];
  final run = <SessionTranscriptDisplayEntry>[];
  void endRun() {
    if (run.whereType<ToolTranscriptDisplayEntry>().length >= 2) {
      folded.add(StepsTranscriptDisplayEntry(steps: List.unmodifiable(run)));
    } else {
      folded.addAll(run);
    }
    run.clear();
  }

  for (var index = 0; index < rows.length; index++) {
    final row = rows[index];
    final isLast = index == rows.length - 1;
    if (_folds(row, inTail: index >= tail, isLast: isLast)) {
      run.add(row);
    } else {
      endRun();
      folded.add(row);
    }
  }
  endRun();
  return List.unmodifiable(folded);
}

/// Whether [entry] is something the agent did or thought, and not a row the
/// reader has to see on its own.
bool _isStep(SessionTranscriptDisplayEntry entry) => switch (entry) {
  ToolTranscriptDisplayEntry() || StepsTranscriptDisplayEntry() => true,
  MessageTranscriptDisplayEntry(:final message) =>
    message.type == AgentMessageType.thinking ||
        message.contextInjection != null,
};

bool _folds(
  SessionTranscriptDisplayEntry entry, {
  required bool inTail,
  required bool isLast,
}) {
  if (!_isStep(entry)) return false;
  if (entry is! ToolTranscriptDisplayEntry) return !isLast;
  if (resolveToolRowKind(call: entry.call, result: entry.result) ==
      ToolRowKind.message) {
    return false;
  }
  return switch (resolveToolRowOutcome(
    call: entry.call,
    result: entry.result,
  )) {
    ToolRowOutcome.failed || ToolRowOutcome.interrupted => false,
    ToolRowOutcome.running => !inTail,
    ToolRowOutcome.done => !inTail || entry.result != null,
  };
}

/// Drops the half rows of scripts whose calls have rows of their own.
///
/// A script with both its call and its result is dropped where its page is
/// projected, since only the messages say which calls ran in between. Here the
/// call is still without its result (it is running, or the result is on
/// another page) and is followed by a call it made, or the result is without
/// its call and follows one.
List<SessionTranscriptDisplayEntry> _withoutScriptsThatShowTheirCalls(
  List<SessionTranscriptDisplayEntry> entries,
) {
  bool madeByScript(Iterable<SessionTranscriptDisplayEntry> neighbors) {
    for (final next in neighbors) {
      if (next is ToolTranscriptDisplayEntry) {
        return next.displayClass != ToolDisplayClass.script;
      }
      if (!_isStep(next)) return false;
    }
    return false;
  }

  bool hidden(int index) {
    final entry = entries[index];
    if (entry is! ToolTranscriptDisplayEntry ||
        entry.displayClass != ToolDisplayClass.script) {
      return false;
    }
    if (entry.result == null) return madeByScript(entries.skip(index + 1));
    return entry.call == null &&
        resolveToolRowOutcome(result: entry.result) == ToolRowOutcome.done &&
        madeByScript([
          for (var before = index - 1; before >= 0; before--) entries[before],
        ]);
  }

  return [
    for (var index = 0; index < entries.length; index++)
      if (!hidden(index)) entries[index],
  ];
}

/// How much of each kind a folded run did.
final class TranscriptStepsSummary {
  /// Creates the counts.
  const TranscriptStepsSummary({
    required this.commands,
    required this.filesRead,
    required this.filesEdited,
    required this.searches,
    required this.pages,
    required this.otherTools,
    required this.durationMs,
  });

  /// Counts the calls in [tools].
  factory TranscriptStepsSummary.of(
    Iterable<ToolTranscriptDisplayEntry> tools,
  ) {
    var commands = 0;
    var searches = 0;
    var pages = 0;
    var otherTools = 0;
    var unnamedReads = 0;
    var unnamedEdits = 0;
    var durationMs = 0.0;
    final read = <String>{};
    final edited = <String>{};
    for (final tool in tools) {
      final call = tool.call;
      final result = tool.result;
      durationMs += result?.toolDurationMs ?? 0;
      switch (resolveToolRowKind(call: call, result: result)) {
        case ToolRowKind.command || ToolRowKind.script:
          commands += 1;
        case ToolRowKind.read:
          final path =
              (result?.toolSemantic ?? call?.toolSemantic)?.fileRead?.path ??
              result?.raw['path'];
          if (path is String) {
            read.add(path);
          } else {
            unnamedReads += 1;
          }
        case ToolRowKind.edit:
          final paths = toolEditedPaths(call: call, result: result);
          if (paths.isEmpty) unnamedEdits += 1;
          edited.addAll(paths);
        case ToolRowKind.search:
          searches += 1;
        case ToolRowKind.web:
          pages += 1;
        case ToolRowKind.message || ToolRowKind.other:
          otherTools += 1;
      }
    }
    return TranscriptStepsSummary(
      commands: commands,
      filesRead: read.length + unnamedReads,
      filesEdited: edited.length + unnamedEdits,
      searches: searches,
      pages: pages,
      otherTools: otherTools,
      durationMs: durationMs,
    );
  }

  /// Commands run.
  final int commands;

  /// Different files read.
  final int filesRead;

  /// Different files changed.
  final int filesEdited;

  /// Searches and lookups.
  final int searches;

  /// Web searches and pages opened.
  final int pages;

  /// Calls to any other tool.
  final int otherTools;

  /// Time the calls took, as far as their sources measured it.
  final double durationMs;
}
