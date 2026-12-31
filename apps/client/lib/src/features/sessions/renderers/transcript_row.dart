part of 'message_renderer_registry.dart';

/// How much a transcript row asks to be read.
enum _TranscriptRowTone {
  /// Something made for the reader, such as a file: as large as the reply.
  strong,

  /// Something the agent did, which the reader can skip: small and gray.
  quiet,

  /// Something went wrong: in the error color.
  error,
}

/// Width of a row's icon and the gap after it, which is where its opened body
/// starts.
const double _transcriptRowIndent = 24;

/// The one format for everything between a prompt and a reply.
///
/// One small gray line: an icon for the kind, a title in plain words, what it
/// was about, and only a fact worth a glance. Tapping the row opens [body]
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
    this.titleIsCode = false,
    this.detailIsCode = false,
    this.trailing,
    this.trailingKey,
    this.failed = false,
    this.action,
    this.tone = _TranscriptRowTone.quiet,
    this.titleLines = 1,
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

  /// Whether [title] is code, drawn in the code font.
  final bool titleIsCode;

  /// What the title leaves out, after it.
  final String? detail;

  /// Whether [detail] is code, drawn in the code font.
  final bool detailIsCode;

  /// A short fact after the words.
  final String? trailing;
  final Key? trailingKey;

  /// Whether [trailing] says that it went wrong. Only that is red.
  final bool failed;

  /// Controls after [trailing], outside the row's own tap target.
  final Widget? action;
  final _TranscriptRowTone tone;

  /// Lines the title may take while the row is closed; null shows all of it.
  /// With more than one, [detail] stands under it.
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
    final base = theme.textTheme.bodyMedium?.copyWith(
      fontSize: 13,
      color: tokens.textSecondary,
    );
    TextStyle? code(TextStyle? style) => style?.copyWith(
      fontFamily: kMonoFontFamily,
      fontFamilyFallback: kMonoFontFallback,
      fontSize: 12,
    );
    final titleStyle = error
        ? base?.copyWith(color: theme.colorScheme.error)
        : tone == _TranscriptRowTone.strong
        ? theme.textTheme.bodyMedium?.copyWith(
            color: tokens.textPrimary,
            fontWeight: FontWeight.w600,
          )
        : titleIsCode
        ? code(base)
        : base;
    final detailStyle = base?.copyWith(color: tokens.textTertiary);
    final detail = this.detail?.trim();
    final lines = expanded ?? false ? null : titleLines;
    final touch = usesTouchSizes(context);
    final fact = trailing;
    Widget row = ConstrainedBox(
      constraints: BoxConstraints(minHeight: touch ? 40 : 28),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 4),
        child: Align(
          alignment: AlignmentDirectional.centerStart,
          heightFactor: 1,
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              // Beside the title's first line, however many lines it has.
              ConstrainedBox(
                constraints: BoxConstraints(
                  minHeight: MediaQuery.textScalerOf(
                    context,
                  ).scale((base?.fontSize ?? 13) * (base?.height ?? 1.4)),
                ),
                child: Align(
                  widthFactor: 1,
                  heightFactor: 1,
                  child: Icon(
                    icon,
                    size: 16,
                    semanticLabel: iconLabel,
                    color: error
                        ? theme.colorScheme.error
                        : tokens.textTertiary,
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: _RowWords(
                  under: titleLines != 1,
                  title: Text(
                    title,
                    maxLines: lines,
                    overflow: lines == null ? null : TextOverflow.ellipsis,
                    style: titleStyle,
                  ),
                  detail: detail == null || detail.isEmpty
                      ? null
                      : Text(
                          detail,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: detailIsCode ? code(detailStyle) : detailStyle,
                        ),
                  fact: fact == null
                      ? null
                      : Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            if (failed) ...[
                              Icon(
                                Icons.error_outline,
                                size: 14,
                                color: theme.colorScheme.error,
                              ),
                              const SizedBox(width: 4),
                            ],
                            Flexible(
                              child: Text(
                                fact,
                                key: trailingKey,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: failed
                                    ? base?.copyWith(
                                        color: theme.colorScheme.error,
                                      )
                                    : detailStyle,
                              ),
                            ),
                          ],
                        ),
                ),
              ),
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
          padding: const EdgeInsets.fromLTRB(_transcriptRowIndent, 4, 0, 8),
          child: body,
        ),
      ],
    );
  }
}

/// The words of a row on one line: its title, what it was about, and a fact.
///
/// The title and the fact come first. What it was about gets the width they
/// leave, but never less than a third while it has that much to say. A flex
/// would instead give each of them the same share and leave gaps.
class _RowWords extends MultiChildRenderObjectWidget {
  _RowWords({
    required Widget title,
    required Widget? detail,
    required Widget? fact,
    required this.under,
  }) : super(
         children: [
           title,
           detail ?? const SizedBox.shrink(),
           fact ?? const SizedBox.shrink(),
         ],
       );

  /// Whether the detail stands on a line of its own below the title.
  final bool under;

  @override
  RenderObject createRenderObject(BuildContext context) =>
      _RenderRowWords(under: under);

  @override
  void updateRenderObject(BuildContext context, _RenderRowWords renderObject) {
    renderObject.under = under;
  }
}

class _RowWordsParentData extends ContainerBoxParentData<RenderBox> {}

class _RenderRowWords extends RenderBox
    with
        ContainerRenderObjectMixin<RenderBox, _RowWordsParentData>,
        RenderBoxContainerDefaultsMixin<RenderBox, _RowWordsParentData> {
  // The field is private because setting it lays the words out again.
  // ignore: prefer_initializing_formals
  _RenderRowWords({required bool under}) : _under = under;

  static const double _gap = 8;

  bool get under => _under;
  bool _under;
  set under(bool value) {
    if (_under == value) return;
    _under = value;
    markNeedsLayout();
  }

  @override
  void setupParentData(RenderBox child) {
    if (child.parentData is! _RowWordsParentData) {
      child.parentData = _RowWordsParentData();
    }
  }

  Size _lay(
    BoxConstraints constraints,
    Size Function(RenderBox child, BoxConstraints constraints) size, {
    void Function(RenderBox child, Offset offset)? place,
  }) {
    final title = firstChild!;
    final detail = childAfter(title)!;
    final fact = childAfter(detail)!;
    final width = constraints.maxWidth;
    BoxConstraints within(double max) =>
        BoxConstraints(maxWidth: math.max(0, max));
    final factSize = size(fact, within(width / 2));
    final factWidth = factSize.width == 0 ? 0.0 : factSize.width + _gap;
    final free = width - factWidth;
    var titleSize = size(title, within(free));
    if (_under) {
      final below = size(detail, within(width));
      place?.call(title, Offset.zero);
      place?.call(fact, Offset(titleSize.width + _gap, 0));
      place?.call(detail, Offset(0, titleSize.height));
      return constraints.constrain(
        Size(width, titleSize.height + below.height),
      );
    }
    final wanted = math.min(
      detail.getMaxIntrinsicWidth(double.infinity),
      free / 3,
    );
    if (wanted > 0 && titleSize.width > free - wanted - _gap) {
      titleSize = size(title, within(free - wanted - _gap));
    }
    final detailSize = size(detail, within(free - titleSize.width - _gap));
    final height = math.max(
      titleSize.height,
      math.max(detailSize.height, factSize.height),
    );
    final detailWidth = detailSize.width == 0 ? 0.0 : detailSize.width + _gap;
    // Code is smaller than words: both stand on the middle of their one line.
    final smallest = [
      for (final part in [titleSize, detailSize, factSize])
        if (part.height > 0) part.height,
    ].fold(titleSize.height, math.min);
    final oneLine = titleSize.height < smallest * 1.6;
    Offset at(double x, Size part) =>
        Offset(x, oneLine ? (height - part.height) / 2 : 0);
    place?.call(title, at(0, titleSize));
    place?.call(detail, at(titleSize.width + _gap, detailSize));
    place?.call(fact, at(titleSize.width + detailWidth + _gap, factSize));
    return constraints.constrain(Size(width, height));
  }

  @override
  void performLayout() {
    size = _lay(
      constraints,
      (child, constraints) {
        child.layout(constraints, parentUsesSize: true);
        return child.size;
      },
      place: (child, offset) =>
          (child.parentData! as _RowWordsParentData).offset = offset,
    );
  }

  @override
  Size computeDryLayout(BoxConstraints constraints) => _lay(
    constraints,
    (child, constraints) => child.getDryLayout(constraints),
  );

  @override
  bool hitTestChildren(BoxHitTestResult result, {required Offset position}) =>
      defaultHitTestChildren(result, position: position);

  @override
  void paint(PaintingContext context, Offset offset) =>
      defaultPaint(context, offset);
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
    this.tone = _TranscriptRowTone.quiet,
    this.titleLines = 1,
    this.tapKey,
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
