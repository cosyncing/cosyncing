part of 'message_renderer_registry.dart';

/// How much a transcript row asks to be read.
enum _TranscriptRowTone {
  /// Something the agent did: bold.
  strong,

  /// A line that stands for others: regular weight.
  plain,

  /// Background the reader can skip: regular weight, gray.
  quiet,

  /// Something went wrong: bold, in the error color.
  error,
}

/// Width of a row's icon and the gap after it, which is where its opened body
/// starts.
const double _transcriptRowIndent = 28;

/// The one format for everything between a prompt and a reply.
///
/// An icon for the kind, a title in plain words, one clipped gray line under
/// it, and at the end only a fact worth a glance. Tapping the row opens [body]
/// below it. There is no surface, border or chevron: a turn is a list of these
/// and each of them would be drawn again on every line.
///
/// The row is laid out at the reader's text size and grows with it; its touch
/// target is never under 40 dp.
class _TranscriptRow extends StatelessWidget {
  const _TranscriptRow({
    required this.icon,
    required this.title,
    this.iconLabel,
    this.detail,
    this.detailIsCode = false,
    this.trailing,
    this.trailingKey,
    this.action,
    this.tone = _TranscriptRowTone.strong,
    this.titleLines = 2,
    this.expanded,
    this.onTap,
    this.tapKey,
    this.body,
    super.key,
  });

  final IconData icon;

  /// What the icon says to a screen reader, when the title does not say it.
  final String? iconLabel;
  final String title;

  /// The gray line under the title.
  final String? detail;

  /// Whether [detail] is code, drawn in the code font.
  final bool detailIsCode;

  /// A short fact at the end of the row.
  final String? trailing;
  final Key? trailingKey;

  /// Controls after [trailing], outside the row's own tap target.
  final Widget? action;
  final _TranscriptRowTone tone;

  /// Lines the title may take; null shows all of it.
  final int? titleLines;

  /// Whether [body] is open; null when the row opens nothing.
  final bool? expanded;
  final VoidCallback? onTap;
  final Key? tapKey;

  /// What the open row shows below itself.
  final Widget? body;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final tokens = context.tokens;
    final error = tone == _TranscriptRowTone.error;
    final titleStyle = theme.textTheme.bodyMedium?.copyWith(
      fontWeight: switch (tone) {
        _TranscriptRowTone.strong ||
        _TranscriptRowTone.error => FontWeight.w600,
        _TranscriptRowTone.plain || _TranscriptRowTone.quiet => FontWeight.w400,
      },
      color: switch (tone) {
        _TranscriptRowTone.strong ||
        _TranscriptRowTone.plain => tokens.textPrimary,
        _TranscriptRowTone.quiet => tokens.textSecondary,
        _TranscriptRowTone.error => theme.colorScheme.error,
      },
    );
    final detail = this.detail?.trim();
    final hasDetail = detail != null && detail.isNotEmpty;
    // The icon and the fact stand beside the title's first line, however many
    // lines the row has.
    Widget besideTitle(Widget child) => ConstrainedBox(
      constraints: BoxConstraints(
        minHeight: MediaQuery.textScalerOf(context).scale(
          (titleStyle?.fontSize ?? 14) * (titleStyle?.height ?? 1.4),
        ),
      ),
      child: Align(widthFactor: 1, heightFactor: 1, child: child),
    );
    Widget row = ConstrainedBox(
      constraints: const BoxConstraints(minHeight: 40),
      child: Padding(
        padding: const EdgeInsets.all(4),
        child: Align(
          alignment: AlignmentDirectional.centerStart,
          heightFactor: 1,
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              besideTitle(
                Icon(
                  icon,
                  size: 16,
                  semanticLabel: iconLabel,
                  color: error ? theme.colorScheme.error : tokens.textSecondary,
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      title,
                      maxLines: titleLines,
                      overflow: titleLines == null
                          ? null
                          : TextOverflow.ellipsis,
                      style: titleStyle,
                    ),
                    if (hasDetail)
                      Text(
                        detail,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.bodySmall?.copyWith(
                          color: tokens.textSecondary,
                          fontFamily: detailIsCode ? kMonoFontFamily : null,
                          fontFamilyFallback: detailIsCode
                              ? kMonoFontFallback
                              : null,
                        ),
                      ),
                  ],
                ),
              ),
              if (trailing case final String trailing) ...[
                const SizedBox(width: 8),
                ConstrainedBox(
                  constraints: BoxConstraints(
                    maxWidth: math.min(
                      MediaQuery.textScalerOf(context).scale(160),
                      MediaQuery.sizeOf(context).width * 0.35,
                    ),
                  ),
                  child: besideTitle(
                    Text(
                      trailing,
                      key: trailingKey,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.labelSmall?.copyWith(
                        color: error
                            ? theme.colorScheme.error
                            : tokens.textSecondary,
                      ),
                    ),
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
    if (onTap != null) {
      // One operable row to a screen reader: its words, that it is a button,
      // and whether it is open.
      row = MergeSemantics(
        child: Semantics(
          button: true,
          expanded: expanded,
          child: InkWell(
            key: tapKey,
            onTap: onTap,
            borderRadius: BorderRadius.circular(tokens.radiusSm),
            child: row,
          ),
        ),
      );
    }
    if (action case final Widget action) {
      row = Row(
        children: [
          Expanded(child: row),
          action,
        ],
      );
    }
    final body = this.body;
    if (body == null) return row;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        row,
        Padding(
          padding: const EdgeInsets.fromLTRB(_transcriptRowIndent, 4, 4, 8),
          child: body,
        ),
      ],
    );
  }
}

/// A [_TranscriptRow] that opens and closes itself.
class _DisclosureRow extends StatefulWidget {
  const _DisclosureRow({
    required this.icon,
    required this.title,
    required this.body,
    this.iconLabel,
    this.detail,
    this.detailIsPreview = false,
    this.tone = _TranscriptRowTone.strong,
    this.titleLines = 2,
    this.tapKey,
    super.key,
  });

  final IconData icon;
  final String? iconLabel;
  final String title;
  final String? detail;

  /// Whether [detail] is the start of what [body] shows whole, so an open row
  /// leaves it out.
  final bool detailIsPreview;
  final _TranscriptRowTone tone;
  final int? titleLines;
  final Key? tapKey;

  /// Builds what the open row shows; null when it has nothing more to say and
  /// so is not a button.
  final WidgetBuilder? body;

  @override
  State<_DisclosureRow> createState() => _DisclosureRowState();
}

class _DisclosureRowState extends State<_DisclosureRow> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final body = widget.body;
    final open = _expanded && body != null;
    return _TranscriptRow(
      icon: widget.icon,
      iconLabel: widget.iconLabel,
      title: widget.title,
      detail: open && widget.detailIsPreview ? null : widget.detail,
      tone: widget.tone,
      titleLines: widget.titleLines,
      tapKey: widget.tapKey,
      expanded: body == null ? null : open,
      onTap: body == null ? null : () => setState(() => _expanded = !_expanded),
      body: open ? Builder(builder: body) : null,
    );
  }
}

/// The facts about a row that are only worth reading once it is open.
class _RowFacts extends StatelessWidget {
  const _RowFacts({this.facts = const []});

  /// Facts after the time of day, in reading order.
  final List<String?> facts;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final timestamp = TranscriptMessageMetadataScope.timestampOf(context);
    final shown = [
      if (timestamp != null) _formatTranscriptTime(timestamp),
      ...facts.whereType<String>(),
    ];
    if (shown.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: Text(
        shown.reduce(l10n.toolSummarySeparator),
        key: const Key('transcript-row-facts'),
        style: Theme.of(context).textTheme.labelSmall?.copyWith(
          color: context.tokens.textSecondary,
        ),
      ),
    );
  }
}

/// A row for a record without a view of its own: its name, and one line of what
/// it says. Fields and longer text open on demand.
Widget _recordRow({
  required IconData icon,
  required String title,
  String? summary,
  List<MapEntry<String, Object?>> fields = const [],
  Widget? content,
}) {
  final text = summary?.trim() ?? '';
  final shown = [
    for (final field in visibleTranscriptPayloadRows(
      summary: text,
      rows: fields,
    ))
      if (_stringifyPayloadValue(field.value).trim() != title) field,
  ];
  final isLong = text.length > 80 || text.contains('\n');
  return _DisclosureRow(
    icon: icon,
    title: title,
    detail: _rowPreview(text),
    detailIsPreview: isLong,
    body: !isLong && shown.isEmpty && content == null
        ? null
        : (context) => Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (isLong) _MarkdownBody(source: text),
              for (final field in shown) _TranscriptDetailRow(row: field),
              if (content != null) ...[
                if (isLong || shown.isNotEmpty) const SizedBox(height: 8),
                content,
              ],
              const _RowFacts(),
            ],
          ),
  );
}

/// A request that turns into a row once somebody answered it.
///
/// While it is open it is the card the reader has to act on. Afterwards it is
/// a line like any other, and opening it shows the card with the answer given.
/// The card stays mounted throughout, so what it knows about its own answer
/// survives the change.
class _RequestRow extends StatefulWidget {
  const _RequestRow({
    required this.settled,
    required this.icon,
    required this.title,
    required this.detail,
    required this.card,
  });

  final bool settled;
  final IconData icon;
  final String title;
  final String? detail;
  final Widget card;

  @override
  State<_RequestRow> createState() => _RequestRowState();
}

class _RequestRowState extends State<_RequestRow> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final asRow = widget.settled;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        if (asRow)
          _TranscriptRow(
            key: const ValueKey('request-row'),
            icon: widget.icon,
            title: widget.title,
            detail: _rowPreview(widget.detail),
            tapKey: const Key('transcript-request-toggle'),
            expanded: _open,
            onTap: () => setState(() => _open = !_open),
          ),
        Offstage(
          key: const ValueKey('request-card'),
          offstage: asRow && !_open,
          child: Padding(
            padding: asRow
                ? const EdgeInsets.fromLTRB(_transcriptRowIndent, 0, 4, 8)
                : EdgeInsets.zero,
            child: widget.card,
          ),
        ),
      ],
    );
  }
}

/// The first line of [text] that says something, for a row's gray line.
String? _rowPreview(String? text) {
  if (text == null) return null;
  final head = text.length > 600 ? text.substring(0, 600) : text;
  for (final line in head.split('\n')) {
    // A heading or list mark is formatting, not part of what was said.
    final words = line.replaceFirst(RegExp(r'^\s*(?:#{1,6}|[-*>])\s+'), '');
    if (words.trim().isNotEmpty) return words.trim();
  }
  return null;
}
