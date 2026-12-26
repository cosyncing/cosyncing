part of 'message_renderer_registry.dart';

/// Several finished calls as one line: "Ran 2 commands, read 3 files".
///
/// The line is only a header. The rows it stands for are rows of the list, so
/// opening a run of hundreds of calls builds the ones on screen and no more.
class _StepsRow extends StatelessWidget {
  const _StepsRow({
    required this.steps,
    required this.open,
    required this.onToggle,
  });

  final StepsTranscriptDisplayEntry steps;
  final bool open;
  final VoidCallback onToggle;

  @override
  Widget build(BuildContext context) {
    final summary = TranscriptStepsSummary.of(steps.tools);
    // A summary of other rows is no part of what was said, so copying across
    // it leaves it out.
    return SelectionContainer.disabled(
      child: _TranscriptRow(
        icon: Icons.checklist,
        title: _stepsTitle(AppLocalizations.of(context), summary),
        tone: _TranscriptRowTone.plain,
        trailing: _rowDuration(summary.durationMs),
        tapKey: const Key('transcript-steps-toggle'),
        expanded: open,
        onTap: onToggle,
      ),
    );
  }
}

String _stepsTitle(AppLocalizations l10n, TranscriptStepsSummary summary) {
  final parts = [
    if (summary.commands > 0) l10n.stepsCommands(summary.commands),
    if (summary.filesRead > 0) l10n.stepsFilesRead(summary.filesRead),
    if (summary.filesEdited > 0) l10n.stepsFilesEdited(summary.filesEdited),
    if (summary.searches > 0) l10n.stepsSearches(summary.searches),
    if (summary.pages > 0) l10n.stepsPages(summary.pages),
  ];
  if (summary.otherTools > 0) {
    parts.add(
      parts.isEmpty
          ? l10n.stepsTools(summary.otherTools)
          : l10n.stepsOtherTools(summary.otherTools),
    );
  }
  final title = parts.reduce(l10n.stepsJoin);
  return title.substring(0, 1).toUpperCase() + title.substring(1);
}

/// One call, with what it was in the row and the exact call one tap away.
class _ToolMessageCard extends StatefulWidget {
  const _ToolMessageCard({
    required this.call,
    required this.result,
    required this.initiallyExpanded,
    super.key,
  }) : assert(
         call != null || result != null,
         'a tool card needs a call, a result, or both',
       );

  final AgentMessage? call;
  final AgentMessage? result;
  final bool initiallyExpanded;

  @override
  State<_ToolMessageCard> createState() => _ToolMessageCardState();
}

class _ToolMessageCardState extends State<_ToolMessageCard> {
  late bool _expanded = widget.initiallyExpanded;

  @override
  void didUpdateWidget(_ToolMessageCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.initiallyExpanded != widget.initiallyExpanded) {
      _expanded = widget.initiallyExpanded;
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final message = widget.result ?? widget.call!;
    // Constant work: a collapsed row reads the decoded envelope and never a
    // payload body, however much the call printed.
    final row = resolveToolRow(call: widget.call, result: widget.result);
    final callId = message.toolCallId;
    return _TranscriptRow(
      key: ValueKey(
        'tool-card-${callId ?? message.id ?? identityHashCode(message)}',
      ),
      icon: _toolRowIcon(row.kind),
      title:
          _toolRowTitle(l10n, row) ??
          (widget.result == null
              ? l10n.toolCallRequested
              : l10n.toolReturnedOutput),
      // The open row shows the whole command right below.
      detail: _expanded && row.detailIsCode ? null : _toolRowDetail(l10n, row),
      detailIsCode: row.detailIsCode,
      tone: row.outcome == ToolRowOutcome.failed
          ? _TranscriptRowTone.error
          : _TranscriptRowTone.strong,
      trailing: _toolRowFact(l10n, row, widget.result?.toolDurationMs),
      trailingKey: const Key('tool-row-fact'),
      tapKey: callId != null
          ? ValueKey('tool-$callId-details')
          : widget.call != null
          ? const ValueKey('tool-call-details')
          : const ValueKey('tool-result-details'),
      expanded: _expanded,
      onTap: () => setState(() => _expanded = !_expanded),
      // Built only while open, so a closed row never derives a stream, a
      // preview or a match set.
      body: _expanded
          ? _ToolRowBody(call: widget.call, result: widget.result)
          : null,
    );
  }
}

IconData _toolRowIcon(ToolRowKind kind) => switch (kind) {
  ToolRowKind.command => Icons.terminal_outlined,
  ToolRowKind.read => Icons.description_outlined,
  ToolRowKind.edit => Icons.edit_outlined,
  ToolRowKind.search => Icons.search,
  ToolRowKind.web => Icons.language_outlined,
  ToolRowKind.message => Icons.forum_outlined,
  ToolRowKind.script => Icons.code,
  ToolRowKind.other => Icons.handyman_outlined,
};

/// The row's title in the reader's words, or null when nothing names the call.
String? _toolRowTitle(AppLocalizations l10n, ToolRowPresentation row) {
  if (row.words case final String words when words.isNotEmpty) return words;
  final subject = row.subject;
  switch (row.kind) {
    case ToolRowKind.read:
      return subject == null ? null : l10n.toolRowRead(subject);
    case ToolRowKind.search:
      return subject == null
          ? l10n.toolRowSearchFiles
          : l10n.toolRowSearch(subject);
    case ToolRowKind.web:
      if (subject == null) return l10n.toolRowWebLookup;
      return row.detail == null
          ? l10n.toolRowWebSearch(subject)
          : l10n.toolRowOpenPage(subject);
    case ToolRowKind.edit:
      if (subject == null) return l10n.toolRowChangedFiles(row.editedFiles);
      // An edit that failed or is still going has not edited anything.
      if (row.outcome != ToolRowOutcome.done) return l10n.toolRowEdit(subject);
      return switch (row.editAction) {
        ToolEditAction.created => l10n.toolRowCreated(subject),
        ToolEditAction.deleted => l10n.toolRowDeleted(subject),
        ToolEditAction.renamed => l10n.toolRowRenamed(subject),
        ToolEditAction.edited || null => l10n.toolRowEdited(subject),
      };
    case ToolRowKind.script:
      return l10n.toolRowScript;
    case ToolRowKind.command:
    case ToolRowKind.message:
    case ToolRowKind.other:
      return null;
  }
}

String? _toolRowDetail(AppLocalizations l10n, ToolRowPresentation row) {
  final matches = row.matchCount;
  final files = row.fileCount;
  final counts = row.resultCount != null
      ? l10n.toolSummaryResults(row.resultCount!)
      : matches != null && files != null
      ? l10n.toolSummaryMatchesInFiles(matches, files)
      : matches != null
      ? l10n.toolSummaryMatches(matches)
      : files != null
      ? l10n.toolSummaryFiles(files)
      : null;
  final detail = row.detail;
  if (detail == null || counts == null) return detail ?? counts;
  return l10n.toolSummarySeparator(detail, counts);
}

/// The one fact worth a glance: a problem, the size of an edit, or a long wait.
String? _toolRowFact(
  AppLocalizations l10n,
  ToolRowPresentation row,
  double? durationMs,
) {
  switch (row.outcome) {
    case ToolRowOutcome.running:
      return l10n.toolCommandStateRunning;
    case ToolRowOutcome.failed:
      return l10n.toolCommandStateFailed;
    case ToolRowOutcome.interrupted:
      return l10n.toolCommandStateInterrupted;
    case ToolRowOutcome.done:
      break;
  }
  final additions = row.additions ?? 0;
  final deletions = row.deletions ?? 0;
  if (additions > 0 || deletions > 0) return '+$additions −$deletions';
  return _rowDuration(durationMs);
}

/// A run time long enough to be worth a word.
String? _rowDuration(double? milliseconds) =>
    milliseconds == null || milliseconds < 3000
    ? null
    : _formatToolDuration(milliseconds);

/// What an open call shows: what ran or was asked, then what came back.
class _ToolRowBody extends StatelessWidget {
  const _ToolRowBody({required this.call, required this.result});

  final AgentMessage? call;
  final AgentMessage? result;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final rawDiff = result?.raw['diff'];
    final diff = rawDiff is String && rawDiff.trim().isNotEmpty
        ? rawDiff
        : null;
    // A change set or a reference to fetch a large diff by stands for a diff
    // the message does not carry inline.
    final fileChanges = _FileChangeView.fromRaw(result?.raw['fileChanges']);
    final diffRef = _DiffBodyRefView.fromRaw(result?.raw['diffRef']);
    final hasDiff = diff != null || fileChanges != null || diffRef != null;
    final path = hasDiff ? _stringifyPayloadValue(result?.raw['path']) : '';
    final family = _buildToolFamilyBody(
      resolveToolPresentationFamily(call: call, result: result),
      call,
      result,
    );
    final exitCode = _intValue(result?.raw['exitCode']);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (hasDiff)
          _ToolDiffSection(
            diff: diff,
            path: path.isEmpty ? null : path,
            fileChanges: fileChanges,
            diffRef: diffRef,
          ),
        if (family != null) ...[
          if (hasDiff) const SizedBox(height: 8),
          family,
        ] else if (!hasDiff)
          _ToolExchangeSection(
            asked: _toolPayload(call, _toolInputKeys),
            answered: _toolPayload(result, _toolOutputKeys),
          ),
        _RowFacts(
          facts: [
            _formatToolDuration(result?.toolDurationMs),
            if (exitCode != null && exitCode != 0)
              l10n.exitCodeMetadata(exitCode),
            if (result?.raw['truncated'] == true) l10n.truncated,
          ],
        ),
      ],
    );
  }
}

/// Builds the dedicated open body for [family], or null when the call is shown
/// as what was asked and what came back.
///
/// Called only from an open row: every builder below derives bounded text, so
/// nothing here walks an unbounded payload and nothing is kept once it closes.
Widget? _buildToolFamilyBody(
  ToolPresentationFamily family,
  AgentMessage? call,
  AgentMessage? result,
) {
  switch (family) {
    case ToolPresentationFamily.command:
      final presentation = buildToolCommandPresentation(
        call: call,
        result: result,
        expanded: true,
      );
      return presentation == null
          ? null
          : _ToolCommandSection(presentation: presentation);
    case ToolPresentationFamily.fileRead:
      final presentation = buildToolFileReadPresentation(
        call: call,
        result: result,
      );
      return presentation == null
          ? null
          : _ToolFileReadSection(presentation: presentation);
    case ToolPresentationFamily.search:
      final presentation = buildToolSearchPresentation(
        call: call,
        result: result,
      );
      return presentation == null
          ? null
          : _ToolSearchSection(presentation: presentation);
    case ToolPresentationFamily.web:
      final presentation = buildToolWebPresentation(call: call, result: result);
      return presentation == null
          ? null
          : _ToolWebSection(presentation: presentation);
    case ToolPresentationFamily.edit:
    case ToolPresentationFamily.generic:
      // An edit's diff is drawn by the row body; one without a diff failed or
      // has not run, and its request and reply say why.
      return null;
  }
}

class _ToolMetadataChip extends StatelessWidget {
  const _ToolMetadataChip({required this.label, super.key});

  final String label;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    // Plain inline metadata, not a bordered pill: the row stays low-chrome.
    return Text(
      label,
      style: theme.textTheme.labelSmall?.copyWith(
        color: theme.colorScheme.onSurfaceVariant,
      ),
    );
  }
}

/// Canonical field names that carry a tool's structured input.
const List<String> _toolInputKeys = ['args', 'arguments', 'input'];

/// Canonical field names that carry a tool's structured output.
const List<String> _toolOutputKeys = ['result', 'output', 'error'];

/// The first canonical payload field [message] carries.
Object? _toolPayload(AgentMessage? message, List<String> keys) {
  if (message == null) return null;
  for (final key in keys) {
    final value = message.raw[key];
    if (value != null) return value;
  }
  return null;
}

String? _formatToolDuration(double? milliseconds) {
  if (milliseconds == null || !milliseconds.isFinite || milliseconds < 0) {
    return null;
  }
  if (milliseconds < 1000) return '${milliseconds.round()}ms';
  final seconds = milliseconds / 1000;
  if (seconds < 10) {
    final value = seconds.toStringAsFixed(1);
    final compact = value.endsWith('.0')
        ? value.substring(0, value.length - 2)
        : value;
    return '${compact}s';
  }
  final roundedSeconds = seconds.round();
  if (roundedSeconds < 60) return '${roundedSeconds}s';
  return '${roundedSeconds ~/ 60}m ${roundedSeconds % 60}s';
}
