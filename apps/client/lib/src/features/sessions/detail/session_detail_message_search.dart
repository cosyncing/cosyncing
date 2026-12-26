part of 'session_detail_page.dart';

extension _FindInSession on _TranscriptSurfaceState {
  Future<void> _findInSession(SessionDetailKey session) async {
    _cancelPromptNavigation(restoreFollow: true);
    final source = widget.state.source;
    final generation = widget.state.transcriptResetGeneration;
    final mode = widget.toolDisplayMode;
    final reportView = widget.reportView;
    final controller = widget.controller;
    final selected = await showDialog<_SearchTarget>(
      context: context,
      builder: (context) => _SessionSearchDialog(
        session: session,
        source: source,
        generation: generation,
        mode: mode,
        reportView: reportView,
        controller: controller,
        protectReader: () {
          if (!mounted || !_hostVisible) return false;
          _protectVisibleHistoryRow();
          return true;
        },
      ),
    );
    if (!mounted ||
        selected == null ||
        !_hostVisible ||
        widget.state.source != source ||
        widget.state.transcriptResetGeneration != generation) {
      return;
    }
    final key =
        _itemKeyByStableMessageKey[selected.messageKey] ??
        _itemKeysByIdentity[selected.identity];
    if (key == null) return;
    _landOnMessage(key, AppLocalizations.of(context).sessionFind);
  }
}

typedef _SearchTarget = ({String identity, String? messageKey});
typedef _SearchHit = ({
  _SearchTarget target,
  String text,
  TextRange range,
  bool user,
});

/// Cache one offset (including misses) per immutable message for this query.
/// Live updates only have to scan changed text. Weak keys let released history
/// pages go, and the offsets don't hold the text like a RegExpMatch would.
class _MessageQuery {
  _MessageQuery(String text)
    : pattern = RegExp(
        RegExp.escape(text),
        caseSensitive: false,
        unicode: true,
      );

  final RegExp pattern;
  final _ranges = Expando<TextRange>();

  TextRange _range(AgentMessage message, String text) {
    final cached = _ranges[message];
    if (cached != null) return cached;
    final match = pattern.firstMatch(text);
    return _ranges[message] = match == null
        ? TextRange.empty
        : TextRange(start: match.start, end: match.end);
  }

  bool matches(AgentMessage message) {
    final text = conversationMessageText(message);
    return text != null && _range(message, text).isValid;
  }

  Iterable<_SearchHit> hits(
    SessionDetailState state,
    ToolDisplayMode mode, {
    required bool reportView,
  }) sync* {
    for (final segment in state.transcriptConversationSegments(mode).reversed) {
      final rows = _flattenConversationTurns(
        turns: segment.turns,
        reportView: reportView,
      );
      for (final row in rows.reversed) {
        final message = switch (row) {
          _ChatUserItem(:final message) ||
          _ChatEntryItem(
            entry: MessageTranscriptDisplayEntry(:final message),
          ) => message,
          _ => null,
        };
        if (message == null) continue;
        final text = conversationMessageText(message);
        if (text == null) continue;
        final range = _range(message, text);
        if (!range.isValid) continue;
        yield (
          target: (identity: row.identity, messageKey: row.canonicalMessageKey),
          text: text,
          range: range,
          user: message.type == AgentMessageType.userMessage,
        );
      }
    }
  }
}

class _SessionSearchDialog extends ConsumerStatefulWidget {
  const _SessionSearchDialog({
    required this.session,
    required this.source,
    required this.generation,
    required this.mode,
    required this.reportView,
    required this.controller,
    required this.protectReader,
  });

  final SessionDetailKey session;
  final RosterSource? source;
  final int generation;
  final ToolDisplayMode mode;
  final bool reportView;
  final SessionDetailController controller;
  final bool Function() protectReader;

  @override
  ConsumerState<_SessionSearchDialog> createState() =>
      _SessionSearchDialogState();
}

class _SessionSearchDialogState extends ConsumerState<_SessionSearchDialog> {
  Timer? _debounce;
  _MessageQuery? _query;
  PromptNavigationResult? _scan;
  bool _busy = false;

  void _cancel() {
    _debounce?.cancel();
    if (_busy) widget.controller.cancelPromptNavigation();
    _busy = false;
  }

  @override
  void dispose() {
    _cancel();
    super.dispose();
  }

  void _edit(String value) {
    _cancel();
    setState(() {
      _query = null;
      _scan = null;
    });
    final text = value.trim();
    if (text.isEmpty) return;
    _debounce = Timer(const Duration(milliseconds: 180), () {
      setState(() => _query = _MessageQuery(text));
    });
  }

  Future<void> _older(
    _MessageQuery query,
    String cursor,
    String? sourceCursor,
  ) async {
    if (_busy || !widget.protectReader()) return;
    setState(() => _busy = true);
    final answer = await widget.controller.findEarlierMessage(
      cursor,
      sourceCursor: sourceCursor,
      matches: query.matches,
      displayMode: widget.mode,
    );
    if (!mounted || !_busy || _query != query) return;
    setState(() {
      _busy = false;
      if (answer.outcome != PromptNavigationOutcome.canceled) _scan = answer;
    });
  }

  @override
  Widget build(BuildContext context) {
    final state = watchQualifiedDetail(ref, widget.session);
    if (state.source != widget.source ||
        state.transcriptResetGeneration != widget.generation) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && (ModalRoute.isCurrentOf(context) ?? false)) {
          Navigator.of(context).pop();
        }
      });
      return const SizedBox.shrink();
    }
    final l10n = AppLocalizations.of(context);
    final query = _query;
    final hits =
        query
            ?.hits(
              state,
              widget.mode,
              reportView: widget.reportView,
            )
            .toList() ??
        const <_SearchHit>[];
    return PopScope<_SearchTarget>(
      onPopInvokedWithResult: (popped, _) {
        if (popped) _cancel();
      },
      child: Dialog(
        insetPadding: const EdgeInsets.all(16),
        child: SizedBox(
          width: 520,
          height: 440,
          child: Column(
            children: [
              Row(
                children: [
                  const SizedBox(width: 16),
                  const StrokeIcon(StrokeGlyph.search),
                  const SizedBox(width: 8),
                  Expanded(
                    child: TextField(
                      key: const Key('session-find-input'),
                      autofocus: true,
                      textInputAction: TextInputAction.search,
                      style: Theme.of(context).textTheme.bodyMedium,
                      decoration: InputDecoration.collapsed(
                        hintText: l10n.sessionFind,
                      ),
                      inputFormatters: [LengthLimitingTextInputFormatter(256)],
                      onChanged: _edit,
                    ),
                  ),
                  IconButton(
                    key: const Key('session-find-close'),
                    tooltip: l10n.close,
                    icon: const Icon(Icons.close, size: 18),
                    onPressed: () => Navigator.of(context).pop(),
                  ),
                ],
              ),
              const Divider(height: 1),
              Expanded(
                child: ListView.builder(
                  key: ObjectKey(query),
                  keyboardDismissBehavior:
                      ScrollViewKeyboardDismissBehavior.onDrag,
                  itemCount: hits.length + 1,
                  itemBuilder: (context, index) {
                    if (index == hits.length) {
                      return _footer(state, query, empty: hits.isEmpty);
                    }
                    final hit = hits[index];
                    return ListTile(
                      key: ValueKey('session-find-result-$index'),
                      title: Text(
                        hit.user ? l10n.sessionFindYou : l10n.sessionFindAgent,
                        style: Theme.of(context).textTheme.labelSmall?.copyWith(
                          color: context.tokens.textSecondary,
                        ),
                      ),
                      subtitle: _excerpt(hit),
                      onTap: () => Navigator.of(context).pop(hit.target),
                    );
                  },
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _footer(
    SessionDetailState state,
    _MessageQuery? query, {
    required bool empty,
  }) {
    final l10n = AppLocalizations.of(context);
    final scan = _scan;
    // Start at the most recent hole. After finding a page, skip the gap we
    // just searched. Only a limited or failed walk resumes inside that gap.
    final gaps = state.transcriptHistoryGaps;
    final cursor = switch (scan?.outcome) {
      null =>
        gaps.reversed.map((gap) => gap.reloadCursor).nonNulls.firstOrNull ??
            state.olderHistoryCursor,
      PromptNavigationOutcome.found => scan?.olderCursor,
      PromptNavigationOutcome.start => null,
      _ => scan?.cursor,
    };
    final resume =
        scan?.outcome == PromptNavigationOutcome.limited ||
        scan?.outcome == PromptNavigationOutcome.failed;
    final failed = scan?.outcome == PromptNavigationOutcome.failed;
    final unavailable =
        state.leadingTranscriptHistoryGap != null ||
        gaps.any((gap) => gap.reloadCursor == null) ||
        isHistoryUnavailableGapCode(state.latestHistoryGap?.code);
    final blocked =
        state.historyPagingBlockedAt(cursor) ||
        !widget.controller.canFindPreviousPrompt ||
        (failed && scan?.retryable == false);
    final offline =
        state.connectionStatus != SessionDetailConnectionStatus.connected;
    return Padding(
      padding: const EdgeInsets.all(16),
      child: Column(
        children: [
          if (query == null)
            Text(l10n.sessionFindHint)
          else if (_busy) ...[
            const LinearProgressIndicator(),
            Text(l10n.sessionHistoryLoadingEarlier),
          ] else ...[
            if (empty)
              Text(
                cursor != null || unavailable
                    ? l10n.sessionFindNoLoaded
                    : l10n.sessionFindNone,
              ),
            if (unavailable || (cursor != null && blocked))
              Text(l10n.sessionFindPartial),
            if (cursor != null && !blocked)
              if (offline)
                Text(l10n.sessionHistoryReconnectToLoad)
              else ...[
                if (failed) Text(l10n.sessionHistoryLoadFailed),
                TextButton(
                  key: const Key('session-find-older'),
                  onPressed: () => unawaited(
                    _older(
                      query,
                      cursor,
                      resume ? scan?.sourceCursor : null,
                    ),
                  ),
                  child: Text(
                    failed
                        ? l10n.retry
                        : resume
                        ? l10n.sessionFindContinue
                        : l10n.sessionFindOlder,
                  ),
                ),
              ],
          ],
        ],
      ),
    );
  }

  Widget _excerpt(_SearchHit hit) {
    final text = hit.text;
    final range = hit.range;
    var start = math.max(0, range.start - 32);
    var end = math.min(text.length, range.end + 80);
    if (start > 0 && _lowSurrogate(text.codeUnitAt(start))) start--;
    if (end < text.length && _lowSurrogate(text.codeUnitAt(end))) end++;
    String slice(int from, int to) =>
        text.substring(from, to).replaceAll(RegExp(r'\s+'), ' ');
    return Text.rich(
      TextSpan(
        children: [
          if (start > 0) const TextSpan(text: '…'),
          TextSpan(text: slice(start, range.start)),
          TextSpan(
            text: slice(range.start, range.end),
            style: TextStyle(
              color: context.tokens.textPrimary,
              backgroundColor: context.tokens.accentSurface,
              fontWeight: FontWeight.w700,
            ),
          ),
          TextSpan(text: slice(range.end, end)),
          if (end < text.length) const TextSpan(text: '…'),
        ],
      ),
      style: Theme.of(context).textTheme.bodyMedium,
      maxLines: 3,
      overflow: TextOverflow.ellipsis,
    );
  }

  bool _lowSurrogate(int code) => code >= 0xdc00 && code <= 0xdfff;
}
