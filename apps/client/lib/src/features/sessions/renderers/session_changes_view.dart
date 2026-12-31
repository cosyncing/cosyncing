part of 'message_renderer_registry.dart';

/// Width from which removed lines stand beside the added ones.
const double kSideBySideWidth = 900;

/// The messages of one conversation turn, for [SessionChangesView].
typedef SessionChangeTurn = ({
  /// Stable identity of the turn.
  String key,

  /// The prompt that opened it, when it is loaded.
  AgentMessage? prompt,
  List<AgentMessage> messages,
});

/// One edit of a file, as its message carries it.
typedef _Edit = ({
  AgentMessage message,
  AgentMessage? prompt,
  String? diff,
  _DiffBodyRefView? reference,

  /// All files of the message and this one's place among them: a body stored
  /// on the server holds the edits of all of them.
  List<_FileChangeView>? files,
  int index,
  bool binary,
  bool truncated,
  bool elided,
});

class _ChangedFile {
  _ChangedFile(this.path);

  final String path;
  final edits = <_Edit>[];
  int? additions;
  int? deletions;
}

/// What a message changed, read once: messages are immutable and a page
/// rebuild asks for every one of them.
final Expando<List<_FileChangeView>> _changesOf = Expando('file changes');

List<_FileChangeView> _changesIn(AgentMessage message) {
  if (message.type != AgentMessageType.toolResult &&
      message.type != AgentMessageType.fsEdit) {
    return const [];
  }
  return _changesOf[message] ??= () {
    final raw = message.raw;
    final diff = raw['diff'];
    final path = raw['path'];
    int? count(String key) =>
        raw[key] is num ? (raw[key] as num).toInt() : null;
    final files =
        _FileChangeView.fromRaw(raw['fileChanges']) ??
        [
          if (message.type == AgentMessageType.fsEdit ||
              (diff is String && diff.isNotEmpty) ||
              raw['diffRef'] is Map ||
              // Held without its body: its counts say it was an edit.
              (raw['bodyElided'] == true && count('additions') != null))
            _FileChangeView(
              path: path is String ? path : '',
              operation: 'edit',
              diff: diff is String && diff.isNotEmpty ? diff : null,
              truncated: raw['truncated'] == true,
            ),
        ];
    return [
      for (final file in files)
        _FileChangeView(
          path: file.path,
          previousPath: file.previousPath,
          operation: file.operation,
          diff: file.diff,
          binary: file.binary,
          truncated: file.truncated,
          additions:
              file.additions ??
              (files.length == 1 ? count('additions') : null) ??
              _countOf(file, DiffLineKind.addition),
          deletions:
              file.deletions ??
              (files.length == 1 ? count('deletions') : null) ??
              _countOf(file, DiffLineKind.deletion),
        ),
    ];
  }();
}

int? _countOf(_FileChangeView file, DiffLineKind kind) {
  final diff = file.diff;
  if (diff == null || file.binary || file.truncated) return null;
  return parseUnifiedDiff(
    diff,
    maxLines: 1 << 22,
  ).lines.where((line) => line.kind == kind).length;
}

/// [path] as it reads inside the session's folder.
String _pathInside(String path, String? cwd) {
  if (cwd == null || cwd.isEmpty || path.length <= cwd.length) return path;
  final rest = path.substring(cwd.length);
  return path.startsWith(cwd) && (rest[0] == '/' || rest[0] == r'\')
      ? rest.substring(1)
      : path;
}

List<_ChangedFile> _changedFiles(
  Iterable<SessionChangeTurn> turns,
  String? cwd,
) {
  final files = <String, _ChangedFile>{};
  for (final turn in turns) {
    for (final message in turn.messages) {
      final changes = _changesIn(message);
      for (final (index, change) in changes.indexed) {
        final path = _pathInside(change.path, cwd);
        final file = files[path] ??= _ChangedFile(path);
        file.edits.add((
          message: message,
          prompt: turn.prompt,
          diff: change.diff,
          reference: _DiffBodyRefView.fromRaw(message.raw['diffRef']),
          files: changes,
          index: index,
          binary: change.binary,
          truncated: change.truncated,
          elided: message.raw['bodyElided'] == true,
        ));
        if (change.additions case final count?) {
          file.additions = (file.additions ?? 0) + count;
        }
        if (change.deletions case final count?) {
          file.deletions = (file.deletions ?? 0) + count;
        }
      }
    }
  }
  return files.values.toList(growable: false);
}

/// Every file the loaded conversation changed, as a list and as one review.
class SessionChangesView extends ConsumerStatefulWidget {
  /// Creates the view.
  const SessionChangesView({
    required this.turns,
    required this.complete,
    required this.onShowInChat,
    required this.onShowToolCalls,
    this.cwd,
    this.background,
    super.key,
  });

  /// The loaded turns, oldest first.
  final List<SessionChangeTurn> turns;

  /// Whether [turns] is the whole conversation.
  final bool complete;

  /// Leads to an edit in the chat, or to [AgentMessage] `prompt` where the
  /// chat does not show the edit.
  final void Function(AgentMessage edit, AgentMessage? prompt) onShowInChat;

  /// Shows the tool calls again, whose content is not kept while hidden.
  final VoidCallback onShowToolCalls;

  /// The session's folder.
  final String? cwd;

  /// What the view stands on, for the headers that stay while lines scroll
  /// under them; null takes the page's color.
  final Color? background;

  @override
  ConsumerState<SessionChangesView> createState() => _SessionChangesViewState();
}

class _SessionChangesViewState extends ConsumerState<SessionChangesView> {
  final _scroll = ScrollController();

  /// The gap above each file, where the file starts.
  final _starts = <String, GlobalKey>{};

  /// The turn shown, or the whole conversation.
  String? _turn;

  /// Files opened or closed one by one, and the choice for all others. A
  /// single file is open from the start.
  final _open = <String, bool>{};
  bool? _allOpen;

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  void _toggle(String path, {required bool open}) {
    // A closing file takes its lines from above the reader too: stay at it.
    final start = _starts[path]?.currentContext?.findRenderObject();
    if (open && start is RenderSliver && _scroll.hasClients) {
      final top = start.constraints.precedingScrollExtent;
      if (_scroll.offset > top) _scroll.jumpTo(top);
    }
    setState(() => _open[path] = !open);
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final tokens = context.tokens;
    final theme = Theme.of(context);
    final turns = [
      for (final turn in widget.turns.reversed)
        if (turn.messages.any((message) => _changesIn(message).isNotEmpty))
          turn,
    ];
    final selected = turns.where((turn) => turn.key == _turn).firstOrNull;
    final files = _changedFiles(
      selected == null ? widget.turns : [selected],
      widget.cwd,
    );
    bool isOpen(_ChangedFile file) =>
        _open[file.path] ?? _allOpen ?? files.length == 1;
    final allOpen = files.every(isOpen);
    final wrap =
        ref
            .watch(conversationDisplayControllerProvider)
            .valueOrNull
            ?.wrapChanges ??
        true;
    final secondary = theme.textTheme.bodySmall?.copyWith(
      color: tokens.textSecondary,
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (turns.isNotEmpty) ...[
          AdaptivePicker<String?>(
            key: const Key('session-changes-turn'),
            title: l10n.sessionChangesTurn,
            value: selected?.key,
            options: [
              PickerOption(value: null, label: l10n.sessionChangesAll),
              for (final turn in turns)
                PickerOption(
                  value: turn.key,
                  label: switch (turn.prompt) {
                    final prompt? => switch (_firstLine(
                      conversationMessageText(prompt) ?? '',
                    )) {
                      // Attachments alone.
                      '' => '…',
                      final words => words,
                    },
                    null => l10n.sessionChangesEarlierTurn,
                  },
                ),
            ],
            onChanged: (value) {
              setState(() => _turn = value);
              if (_scroll.hasClients) _scroll.jumpTo(0);
            },
          ),
          Row(
            children: [
              Expanded(
                child: Text.rich(
                  TextSpan(
                    children: [
                      TextSpan(text: l10n.sessionChangesTotal(files.length)),
                      const TextSpan(text: '  '),
                      _lineCounts(
                        tokens,
                        files.fold<int>(
                          0,
                          (sum, file) => sum + (file.additions ?? 0),
                        ),
                        files.fold<int>(
                          0,
                          (sum, file) => sum + (file.deletions ?? 0),
                        ),
                      ),
                    ],
                  ),
                  key: const Key('session-changes-total'),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: secondary,
                ),
              ),
              IconButton(
                key: const Key('session-changes-wrap'),
                tooltip: l10n.fileViewerWrap,
                isSelected: wrap,
                icon: Icon(
                  Icons.wrap_text,
                  size: 16,
                  color: wrap ? tokens.accent : tokens.textSecondary,
                ),
                onPressed: () => unawaited(
                  ref
                      .read(conversationDisplayControllerProvider.notifier)
                      .updatePreferences(wrapChanges: !wrap),
                ),
              ),
              IconButton(
                key: const Key('session-changes-open-all'),
                tooltip: allOpen
                    ? l10n.sessionChangesCloseAll
                    : l10n.sessionChangesOpenAll,
                icon: Icon(
                  allOpen ? Icons.unfold_less : Icons.unfold_more,
                  size: 16,
                  color: tokens.textSecondary,
                ),
                onPressed: () {
                  setState(() {
                    _open.clear();
                    _allOpen = !allOpen;
                  });
                  if (allOpen && _scroll.hasClients) _scroll.jumpTo(0);
                },
              ),
            ],
          ),
        ],
        Expanded(
          child: LayoutBuilder(
            builder: (context, constraints) => Scrollbar(
              controller: _scroll,
              // Room for the thumb beside the counts, not on them.
              child: Padding(
                padding: const EdgeInsets.only(right: 8),
                child: CustomScrollView(
                  key: const Key('session-changes-list'),
                  controller: _scroll,
                  slivers: [
                    if (files.isEmpty)
                      SliverToBoxAdapter(
                        child: Padding(
                          padding: const EdgeInsets.symmetric(vertical: 24),
                          child: Text(
                            l10n.sessionChangesNone,
                            style: secondary,
                          ),
                        ),
                      ),
                    for (final file in files) ...[
                      SliverToBoxAdapter(
                        key: _starts[file.path] ??= GlobalKey(),
                        child: const SizedBox(height: 4),
                      ),
                      SliverMainAxisGroup(
                        slivers: [
                          PinnedHeaderSliver(
                            child: _ChangedFileHeader(
                              file: file,
                              open: isOpen(file),
                              background:
                                  widget.background ??
                                  theme.scaffoldBackgroundColor,
                              onTap: () =>
                                  _toggle(file.path, open: isOpen(file)),
                            ),
                          ),
                          if (isOpen(file))
                            SliverList.builder(
                              itemCount: file.edits.length,
                              itemBuilder: (context, index) => _ChangedFileEdit(
                                edit: file.edits[index],
                                split:
                                    wrap &&
                                    constraints.maxWidth >= kSideBySideWidth,
                                onShowInChat: widget.onShowInChat,
                                onShowToolCalls: widget.onShowToolCalls,
                              ),
                            ),
                        ],
                      ),
                    ],
                    if (!widget.complete)
                      SliverToBoxAdapter(
                        child: Padding(
                          padding: const EdgeInsets.symmetric(vertical: 16),
                          child: Text(
                            l10n.sessionChangesLoadedOnly,
                            key: const Key('session-changes-loaded-only'),
                            style: theme.textTheme.labelSmall?.copyWith(
                              color: tokens.textTertiary,
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }
}

String _firstLine(String text) {
  final line = text.trimLeft().split('\n').first;
  return line.characters.take(100).toString();
}

/// `+12 −3`; a side without lines stays away.
TextSpan _lineCounts(AppTokens tokens, int? additions, int? deletions) =>
    TextSpan(
      children: [
        if ((additions ?? 0) > 0)
          TextSpan(
            text: '+$additions',
            style: TextStyle(color: tokens.diffAddText),
          ),
        if ((additions ?? 0) > 0 && (deletions ?? 0) > 0)
          const TextSpan(text: ' '),
        if ((deletions ?? 0) > 0)
          TextSpan(
            text: '−$deletions',
            style: TextStyle(color: tokens.diffRemoveText),
          ),
      ],
    );

class _ChangedFileHeader extends StatelessWidget {
  const _ChangedFileHeader({
    required this.file,
    required this.open,
    required this.background,
    required this.onTap,
  });

  final _ChangedFile file;
  final bool open;
  final Color background;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final style = Theme.of(context).textTheme.bodySmall;
    final cut = file.path.lastIndexOf(RegExp(r'[/\\]'));
    return Semantics(
      button: true,
      expanded: open,
      child: Material(
        // It stands on the lines that scroll under it.
        color: background,
        child: InkWell(
          key: Key('session-changes-file-${file.path}'),
          onTap: onTap,
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 40),
            child: Row(
              children: [
                RotatedBox(
                  quarterTurns: open ? 0 : 3,
                  child: StrokeIcon(
                    StrokeGlyph.chevronDown,
                    size: 14,
                    color: tokens.textTertiary,
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text.rich(
                    TextSpan(
                      children: [
                        TextSpan(
                          text: file.path.isEmpty
                              ? AppLocalizations.of(context).sessionViewChanges
                              : file.path.substring(cut + 1),
                          style: TextStyle(
                            color: tokens.textPrimary,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                        if (cut > 0)
                          TextSpan(
                            text: '  ${file.path.substring(0, cut)}',
                            style: TextStyle(color: tokens.textTertiary),
                          ),
                      ],
                    ),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: style,
                  ),
                ),
                const SizedBox(width: 8),
                Text.rich(
                  _lineCounts(tokens, file.additions, file.deletions),
                  style: style,
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _ChangedFileEdit extends StatelessWidget {
  const _ChangedFileEdit({
    required this.edit,
    required this.split,
    required this.onShowInChat,
    required this.onShowToolCalls,
  });

  final _Edit edit;
  final bool split;
  final void Function(AgentMessage edit, AgentMessage? prompt) onShowInChat;
  final VoidCallback onShowToolCalls;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final note = theme.textTheme.bodySmall?.copyWith(
      color: context.tokens.textSecondary,
    );
    final diff = edit.diff;
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              TextButton(
                key: const Key('session-changes-show-in-chat'),
                style: TextButton.styleFrom(
                  padding: const EdgeInsets.symmetric(horizontal: 4),
                ),
                onPressed: () => onShowInChat(edit.message, edit.prompt),
                child: Text(l10n.sessionChangesShowInChat),
              ),
              const Spacer(),
              if (diff != null && !edit.binary)
                IconButton(
                  key: const Key('session-changes-copy'),
                  tooltip: l10n.sessionToolDiffCopy,
                  icon: Icon(
                    Icons.copy_outlined,
                    size: 16,
                    color: context.tokens.textSecondary,
                  ),
                  onPressed: () => unawaited(_copyDiffText(context, diff)),
                ),
            ],
          ),
          if (edit.truncated) Text(l10n.sessionChangesPartial, style: note),
          if (edit.binary)
            Text(l10n.sessionToolDiffBinary, style: note)
          else if (diff != null)
            _DiffView(diff: diff, bare: true, split: split)
          else if (edit.reference case final reference?)
            _DiffRefView(
              reference: reference,
              fileChanges: edit.files,
              only: edit.index,
              split: split,
            )
          else if (edit.elided) ...[
            Text(l10n.sessionChangesHidden, style: note),
            Align(
              alignment: AlignmentDirectional.centerStart,
              child: TextButton(
                key: const Key('session-changes-show-tools'),
                onPressed: onShowToolCalls,
                child: Text(l10n.toolsShow),
              ),
            ),
          ] else
            Text(l10n.sessionChangesMissing, style: note),
        ],
      ),
    );
  }
}

/// [lines] as rows of two: what stood there, and what stands there now.
///
/// Removed lines are set beside the added ones that follow them. A line that
/// did not change, or belongs to neither side, is its own counterpart.
List<({T? left, T? right})> pairDiffLines<T>(
  List<T> lines,
  DiffLineKind Function(T line) kindOf,
) {
  final rows = <({T? left, T? right})>[];
  var at = 0;
  int runOf(DiffLineKind kind) {
    final start = at;
    while (at < lines.length && kindOf(lines[at]) == kind) {
      at++;
    }
    return start;
  }

  while (at < lines.length) {
    final removed = runOf(DiffLineKind.deletion);
    final added = runOf(DiffLineKind.addition);
    final count = math.max(added - removed, at - added);
    for (var row = 0; row < count; row++) {
      rows.add((
        left: removed + row < added ? lines[removed + row] : null,
        right: added + row < at ? lines[added + row] : null,
      ));
    }
    if (count == 0) {
      rows.add((left: lines[at], right: lines[at]));
      at++;
    }
  }
  return rows;
}
