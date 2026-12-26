part of 'message_renderer_registry.dart';

/// Opens an http(s) transcript link when the user taps it.
typedef TranscriptLinkOpener = void Function(Uri uri);

/// Opener invoked when a transcript http/https link is tapped.
///
/// The render layer stays dependency-free: the app wires this once at startup
/// to a real launcher (e.g. `url_launcher`'s `launchUrl`), and tests inject a
/// fake. While null, a web link still renders as tappable but the
/// tap is inert, so the render layer never hard-depends on a launcher and never
/// throws. Web URLs use [isTranscriptHttpUrl]; workspace paths use the
/// enclosing session file-link scope and its broker resolver.
TranscriptLinkOpener? transcriptLinkOpener;

/// Renders a transcript message body as markdown.
///
/// Parsing is dependency-free (see `transcript_markdown.dart`). Plain text with
/// no markdown syntax renders as a single paragraph with identical characters,
/// so non-markdown senders are unaffected.
///
/// Everything here uses plain [Text]/[Text.rich] rather than [SelectableText] so
/// the transcript-level ancestor [SelectionArea] can extend one selection
/// across messages, prose, list items, and fenced code in a single drag.
/// http(s) links are the one interactive exception: they render as a
/// [WidgetSpan] wrapping a tappable [Text], which keeps the render layer free
/// of any gesture-recognizer or launcher dependency.
///
/// A row rebuilds far more often than its text changes: every live update
/// rebuilds the rows on screen, and a streaming reply only ever grows at its
/// end. The body therefore keeps what it built. The same text returns the
/// same widgets, which the framework does not rebuild or lay out again; a
/// text that changed rebuilds only the blocks from the first one that
/// differs, so a streaming reply lays out only its growing end. Parsing goes
/// through [transcriptRenderCache], so a row coming back into view finds its
/// blocks already parsed.
class _MarkdownBody extends StatefulWidget {
  const _MarkdownBody({required this.source});

  /// Key namespace for fenced code sections, so tests can target them.
  static const String codeBlockKeyPrefix = 'markdown-code-block';

  /// Raw message text, possibly containing markdown.
  final String source;

  @override
  State<_MarkdownBody> createState() => _MarkdownBodyState();
}

class _MarkdownBodyState extends State<_MarkdownBody>
    with _MarkdownBlockBuilder<_MarkdownBody> {
  ThemeData? _theme;
  bool _fileScopePresent = false;
  String? _source;
  List<MarkdownBlock> _blocks = const [];

  /// One widget per block of [_blocks], built for [_theme].
  List<Widget> _blockWidgets = const [];
  Widget? _built;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final source = widget.source;
    final work = debugTranscriptRenderWork;
    final previous = _built;
    final fileScopePresent = SessionFileLinkScope.maybeOf(context) != null;
    final sameTheme =
        _sameLook(theme, _theme) && fileScopePresent == _fileScopePresent;
    if (previous != null &&
        sameTheme &&
        (identical(source, _source) || source == _source)) {
      work?.markdownBodyReuses += 1;
      return previous;
    }
    final baseStyle = theme.textTheme.bodyMedium ?? const TextStyle();
    final stopwatch = work == null ? null : (Stopwatch()..start());
    // Text this body has already shown once is changing (a reply streaming
    // in); keeping each version would only push out text that is not.
    final parsed = transcriptRenderCache.markdown(
      source,
      keep: _source == null,
    );
    final blocks = parsed.blocks;
    if (work != null) {
      if (parsed.hit) {
        work.markdownCacheHits += 1;
      } else {
        work
          ..markdownParses += 1
          ..markdownParsedUnits += source.length
          ..markdownParseMicros += stopwatch!.elapsedMicroseconds;
      }
    }

    // The blocks before the first that differs are the widgets built last
    // time, code block numbering included.
    var kept = 0;
    if (sameTheme) {
      final limit = blocks.length < _blocks.length
          ? blocks.length
          : _blocks.length;
      while (kept < limit &&
          sameTranscriptMarkdownBlock(_blocks[kept], blocks[kept])) {
        kept++;
      }
    }
    work?.markdownBlocksReused += kept;
    final blockWidgets = <Widget>[..._blockWidgets.take(kept)];
    var codeBlockIndex = 0;
    for (var i = 0; i < kept; i++) {
      if (blocks[i] is MarkdownCodeBlock) codeBlockIndex++;
    }
    for (var i = kept; i < blocks.length; i++) {
      final block = blocks[i];
      if (block is MarkdownCodeBlock) {
        blockWidgets.add(
          _selectableBlock(
            i,
            _MonospaceDetailSection(
              sourceId: '$codeBlockIndex',
              keyPrefix: _MarkdownBody.codeBlockKeyPrefix,
              text: block.code,
              codeLanguage: block.language,
              // An unclosed fence is a block still streaming in.
              cacheHighlight: block.closed,
            ),
          ),
        );
        codeBlockIndex++;
        continue;
      }
      blockWidgets.add(
        _selectableBlock(
          i,
          _buildBlock(context, theme, baseStyle, block),
          scrolls: block is MarkdownTable,
        ),
      );
    }

    final Widget built;
    if (blocks.isEmpty) {
      // Whitespace-only bodies still occupy their slot without markup.
      built = Text(source, style: baseStyle);
    } else {
      final children = <Widget>[];
      for (var i = 0; i < blocks.length; i++) {
        if (i > 0) {
          children.add(SizedBox(height: _spacingBefore(blocks[i])));
        }
        children.add(blockWidgets[i]);
      }
      built = Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: children,
      );
    }
    _fileScopePresent = fileScopePresent;
    _theme = theme;
    _source = source;
    _blocks = blocks;
    _blockWidgets = blockWidgets;
    _built = built;
    return built;
  }

  /// [child], the block at [index]. Reads the block when it is copied: a kept
  /// widget outlives the block it was built from.
  Widget _selectableBlock(
    int index,
    Widget child, {
    bool scrolls = false,
  }) => _MarkdownBlockSelection(
    owner: this,
    read: () => index < _blocks.length
        ? (block: _blocks[index], source: _source ?? '')
        : null,
    scrolls: scrolls,
    child: child,
  );

  /// Whether blocks built under [previous] still look right under [theme]:
  /// these are all the body reads from it. An equal theme is often a new
  /// copy (`Theme.of` localizes through a small cache), so identity alone
  /// would rebuild every block whenever that cache turned over.
  static bool _sameLook(ThemeData theme, ThemeData? previous) =>
      previous != null &&
      (identical(theme, previous) ||
          (theme.colorScheme == previous.colorScheme &&
              theme.textTheme.bodyMedium == previous.textTheme.bodyMedium &&
              theme.textTheme.titleSmall == previous.textTheme.titleSmall &&
              _markdownInks(theme) == _markdownInks(previous)));

  /// The app's own colors the body draws with.
  static (Color?, Color?, Color?, Color?) _markdownInks(ThemeData theme) {
    final tokens = theme.extension<AppTokens>();
    return (
      tokens?.linkInk,
      tokens?.markdownHeading,
      tokens?.markdownMarker,
      tokens?.inlineCodeFill,
    );
  }
}

/// The block and inline builders every markdown surface shares, so the
/// transcript's body and the file viewer's document cannot drift apart.
mixin _MarkdownBlockBuilder<T extends StatefulWidget> on State<T> {
  double _spacingBefore(MarkdownBlock block) {
    return switch (block) {
      MarkdownHeading(:final level) => level <= 2 ? 16 : 12,
      MarkdownCodeBlock() => 8,
      MarkdownThematicBreak() => 12,
      _ => 8,
    };
  }

  /// Everything but the scroller around a table and the copying of a
  /// selection, both of which [_MarkdownBlockSelection] adds.
  Widget _buildBlock(
    BuildContext context,
    ThemeData theme,
    TextStyle baseStyle,
    MarkdownBlock block,
  ) {
    switch (block) {
      case MarkdownParagraph(:final spans):
        return Text.rich(_inlineSpan(theme, baseStyle, spans));

      case MarkdownHeading(:final level, :final spans):
        return Text.rich(
          _inlineSpan(theme, _headingStyle(theme, baseStyle, level), spans),
        );

      case MarkdownList(:final items):
        final markerStyle = baseStyle.copyWith(
          color: theme.extension<AppTokens>()?.markdownMarker,
        );
        // One column width for the whole list, so its text lines up.
        final digits = items.fold(
          1,
          (widest, item) => math.max(widest, '${item.ordinal ?? ''}'.length),
        );
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            for (final item in items)
              _MarkdownListRow(
                item: item,
                digits: digits,
                markerStyle: markerStyle,
                child: Text.rich(_inlineSpan(theme, baseStyle, item.spans)),
              ),
          ],
        );

      case MarkdownBlockquote(:final spans):
        return Container(
          decoration: BoxDecoration(
            border: Border(
              left: BorderSide(
                color: theme.colorScheme.outlineVariant,
                width: 3,
              ),
            ),
          ),
          padding: const EdgeInsets.only(left: 10, top: 2, bottom: 2),
          child: Text.rich(
            _inlineSpan(
              theme,
              baseStyle.copyWith(color: theme.colorScheme.onSurfaceVariant),
              spans,
            ),
          ),
        );

      case MarkdownThematicBreak():
        return const Divider(height: 1);

      case MarkdownTable(:final header, :final alignments, :final rows):
        return _buildTable(theme, baseStyle, header, alignments, rows);

      // Code blocks are handled by the caller so they can carry a stable index.
      case MarkdownCodeBlock(:final code):
        return Text(code, style: baseStyle);
    }
  }

  Widget _buildTable(
    ThemeData theme,
    TextStyle baseStyle,
    List<List<MarkdownInline>> header,
    List<MarkdownTableAlignment> alignments,
    List<List<List<MarkdownInline>>> rows,
  ) {
    final headerStyle = baseStyle.copyWith(fontWeight: FontWeight.w700);
    final columns = header.length;
    return Table(
      defaultColumnWidth: const IntrinsicColumnWidth(),
      border: TableBorder.all(color: theme.colorScheme.outlineVariant),
      children: [
        TableRow(
          decoration: BoxDecoration(
            color: theme.colorScheme.surfaceContainerHighest,
          ),
          children: [
            for (var c = 0; c < columns; c++)
              _tableCell(theme, headerStyle, header[c], alignments[c]),
          ],
        ),
        for (final row in rows)
          TableRow(
            children: [
              for (var c = 0; c < columns; c++)
                _tableCell(theme, baseStyle, row[c], alignments[c]),
            ],
          ),
      ],
    );
  }

  Widget _tableCell(
    ThemeData theme,
    TextStyle style,
    List<MarkdownInline> spans,
    MarkdownTableAlignment alignment,
  ) {
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      child: Align(
        alignment: switch (alignment) {
          MarkdownTableAlignment.center => Alignment.center,
          MarkdownTableAlignment.right => Alignment.centerRight,
          _ => Alignment.centerLeft,
        },
        child: Text.rich(
          _inlineSpan(theme, style, spans),
          textAlign: switch (alignment) {
            MarkdownTableAlignment.center => TextAlign.center,
            MarkdownTableAlignment.right => TextAlign.right,
            _ => TextAlign.left,
          },
        ),
      ),
    );
  }

  /// Maps a heading level to a compact transcript style.
  ///
  /// Transcript text is `bodyMedium`, so headings stay at body size and stand
  /// out by color, weight and the 4pt-grid spacing in [_spacingBefore] instead
  /// of a font-size jump: a plan heading must not dominate its content. Level
  /// one is capped at `titleSmall` — the app's compact section-heading role.
  /// Every level is w700, the one heavy weight the CJK families share with the
  /// bundled Lato: Latin at w600 looked like body text beside bold Chinese.
  TextStyle _headingStyle(ThemeData theme, TextStyle baseStyle, int level) {
    final style = switch (level) {
      1 => theme.textTheme.titleSmall ?? baseStyle,
      _ => baseStyle,
    };
    return style.copyWith(
      color: theme.extension<AppTokens>()?.markdownHeading,
      fontWeight: FontWeight.w700,
    );
  }

  TextSpan _inlineSpan(
    ThemeData theme,
    TextStyle baseStyle,
    List<MarkdownInline> spans,
  ) {
    return TextSpan(
      style: baseStyle,
      children: [
        for (var i = 0; i < spans.length; i++)
          ?_spanFor(
            theme,
            baseStyle,
            spans[i],
            previous: i == 0 ? null : spans[i - 1],
            next: i + 1 == spans.length ? null : spans[i + 1],
          ),
      ],
    );
  }

  /// Builds web and workspace links as selectable, tappable widget spans.
  /// Ordinary prose and unsupported URI schemes remain plain text spans.
  ///
  /// A label with emphasis inside it is several runs of one link: only the
  /// first carries a file's glyph and only the last a web link's. Returns null
  /// for a file's spelled-out target, which the run before it draws when the
  /// link cannot open.
  InlineSpan? _spanFor(
    ThemeData theme,
    TextStyle baseStyle,
    MarkdownInline span, {
    MarkdownInline? previous,
    MarkdownInline? next,
  }) {
    final href = span.href;
    final continues = href != null && previous?.href == href;
    final style = _styleFor(theme, baseStyle, span);
    if (span.href != null && isTranscriptHttpUrl(span.href)) {
      final uri = Uri.tryParse(span.href!.trim());
      if (uri != null) {
        return WidgetSpan(
          alignment: PlaceholderAlignment.baseline,
          baseline: TextBaseline.alphabetic,
          child: _TranscriptLink(
            uri: uri,
            text: span.text,
            style: style,
            showGlyph: next?.href != href,
          ),
        );
      }
    }
    final reference = span.href != null
        ? transcriptMarkdownFileReference(span.href!)
        : span.code
        ? transcriptFileReference(span.text)
        : null;
    if (reference != null && SessionFileLinkScope.maybeOf(context) != null) {
      if (span.isTarget && continues) return null;
      final target = next != null && next.isTarget && next.href == href
          ? next.text
          : '';
      return WidgetSpan(
        alignment: PlaceholderAlignment.baseline,
        baseline: TextBaseline.alphabetic,
        child: _TranscriptFileLink(
          reference: reference,
          text: span.text,
          unlinkedText: '${span.text}$target',
          style: style,
          inline: true,
          showGlyph: !continues,
          resolveMention: true,
          linkKey: ValueKey('transcript-file-mention-${span.text}'),
        ),
      );
    }
    return TextSpan(text: span.text, style: style);
  }

  TextStyle _styleFor(
    ThemeData theme,
    TextStyle baseStyle,
    MarkdownInline span,
  ) {
    var style = baseStyle;
    if (span.bold) {
      style = style.copyWith(fontWeight: FontWeight.w700);
    }
    if (span.italic) {
      style = style.copyWith(fontStyle: FontStyle.italic);
    }
    if (span.strikethrough) {
      style = style.copyWith(decoration: TextDecoration.lineThrough);
    }
    if (span.code) {
      // A run's background is painted over the selection highlight, so the
      // fill must be translucent for a selection across the run to show.
      // Hosts without the token extension keep the old opaque plane.
      style = style.copyWith(
        fontFamily: kMonoFontFamily,
        fontFamilyFallback: kMonoFontFallback,
        backgroundColor:
            theme.extension<AppTokens>()?.inlineCodeFill ??
            theme.colorScheme.surfaceContainerHighest,
      );
    }
    if (span.href != null && isTranscriptHttpUrl(span.href)) {
      // Workspace link color is owned by _TranscriptFileLink so it follows the
      // capability gate; external URLs are styled here.
      style = style.copyWith(color: _linkInk(theme));
    }
    return style;
  }
}

/// A block, with the text it was parsed from.
typedef _WrittenBlock = ({MarkdownBlock block, String source});

/// Makes a selection in one block copy as Markdown rather than as the words
/// that are drawn: a link keeps its address, a heading its level.
///
/// A table scrolls sideways when it is wider than its row. The scroller is
/// added here because the selection has to be read inside it: from outside,
/// the cells are one run of text.
class _MarkdownBlockSelection extends StatefulWidget {
  const _MarkdownBlockSelection({
    required this.owner,
    required this.read,
    required this.child,
    this.scrolls = false,
  });

  /// What draws the block together with the ones around it.
  final Object owner;

  /// The block as it is now, or null once it is gone.
  final _WrittenBlock? Function() read;

  /// The block as it is drawn.
  final Widget child;

  /// Whether the block scrolls sideways, as a table does.
  final bool scrolls;

  @override
  State<_MarkdownBlockSelection> createState() =>
      _MarkdownBlockSelectionState();
}

class _MarkdownBlockSelectionState extends State<_MarkdownBlockSelection> {
  late final _MarkdownBlockDelegate _delegate = _MarkdownBlockDelegate(this);
  late final _ScrolledBlockDelegate _scrolled = _ScrolledBlockDelegate(
    _delegate,
  );
  bool _linksOpen = false;

  /// Whether a link to [href] opens a file here, and so hides its address.
  bool _opens(String href) =>
      _linksOpen && transcriptMarkdownFileReference(href) != null;

  @override
  void dispose() {
    _scrolled.dispose();
    _delegate.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    _linksOpen = SessionFileLinkScope.maybeOf(context)?.linksEnabled ?? false;
    // Outside a selection area there is nothing to copy, and text in a
    // container of its own would still offer to be selected.
    final selectable = SelectionContainer.maybeOf(context) != null;
    final block = selectable
        ? SelectionContainer(delegate: _delegate, child: widget.child)
        : widget.child;
    if (!widget.scrolls) return block;
    final scroller = SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: block,
    );
    return selectable
        ? SelectionContainer(delegate: _scrolled, child: scroller)
        : scroller;
  }
}

/// Answers for the block inside a scroller, which passes on text alone.
class _ScrolledBlockDelegate extends StaticSelectionContainerDelegate {
  _ScrolledBlockDelegate(this._block);

  final _MarkdownBlockDelegate _block;

  @override
  SelectedContent? getSelectedContent() => _block.getSelectedContent();
}

/// Reads what is selected of one block as Markdown.
///
/// Flutter knows the selection by the text that is drawn. That text is the
/// block's runs one after another, so the selected part of it says which runs,
/// and which part of them, to write.
class _MarkdownBlockDelegate extends LaidOutSelectionDelegate {
  _MarkdownBlockDelegate(this._state);

  final _MarkdownBlockSelectionState _state;

  @override
  SelectedContent? getSelectedContent() {
    final selected = joinSelected();
    final written = _state.widget.read();
    if (selected == null || written == null) return selected;
    final block = written.block;
    final source = normalizeMarkdownNewlines(written.source);
    final range = block.source;
    // The text changed under a selection that has not caught up with it.
    if (range == null || range.end > source.length) return selected;

    final MarkdownCopy? copy;
    if (block is MarkdownCodeBlock) {
      copy = copyMarkdownCode(
        block,
        source: source,
        code: selected.drawn,
        whole: selected.drawn.length == contentLength,
      );
    } else {
      final drawn = drawnMarkdownText(block, opens: _state._opens);
      final part = _selectedPart(drawn);
      copy = part == null
          ? null
          : copyMarkdownBlock(
              block,
              source: source,
              start: part.start,
              end: part.end,
              opens: _state._opens,
            );
    }
    if (copy == null) return selected;
    return SelectedMarkdown(
      drawn: selected.drawn,
      alone: copy.alone,
      joined: copy.joined,
      place: (
        owner: _state.widget.owner,
        source: source,
        start: range.start,
        end: range.end,
      ),
    );
  }

  /// Which part of [drawn], all the text under this delegate, is selected.
  /// Null when what Flutter reports is not that text.
  ({int start, int end})? _selectedPart(String drawn) {
    if (contentLength != drawn.length) return null;
    final picked =
        <({Selectable selectable, int offset, int length, String text})>[];
    var offset = 0;
    for (final selectable in selectables) {
      final length = selectable.contentLength;
      final text = selectable.getSelectedContent()?.plainText ?? '';
      if (text.isNotEmpty) {
        picked.add((
          selectable: selectable,
          offset: offset,
          length: length,
          text: text,
        ));
      }
      offset += length;
    }
    if (picked.isEmpty) return null;
    final first = picked.first;
    // A selection that goes on in the next piece reaches the end of this one.
    final start = picked.length > 1
        ? first.offset + first.length - first.text.length
        : first.offset +
              _selectedOffset(
                first.selectable,
                drawn.substring(first.offset, first.offset + first.length),
                first.text,
              );
    final text = picked.map((piece) => piece.text).join();
    return start >= 0 && drawn.startsWith(text, start)
        ? (start: start, end: start + text.length)
        : null;
  }

  /// Where [text], selected in [selectable], starts in its text [drawn].
  static int _selectedOffset(
    Selectable selectable,
    String drawn,
    String text,
  ) {
    final first = drawn.indexOf(text);
    if (first == -1 || drawn.indexOf(text, first + 1) == -1) return first;
    // The same words more than once. The range tells which, but counts an
    // icon before a link's label as text, so take the words closest to it.
    final range = selectable.getSelection();
    if (range == null) return first;
    final near = math.min(
      math.min(range.startOffset, range.endOffset),
      drawn.length,
    );
    final before = drawn.lastIndexOf(text, near);
    final after = drawn.indexOf(text, near);
    if (before == -1) return after;
    if (after == -1) return before;
    return near - before <= after - near ? before : after;
  }
}

/// Above this many code units a document builds its blocks lazily.
///
/// Below it, the file viewer keeps the eager body it has always used — same
/// widgets, same centred column. Above it, building every block up front is
/// what froze the pane: each block becomes a list item, built only when it
/// scrolls into view.
const int _lazyDocumentCodeUnits = 32 * 1024;

/// Longest piece of one oversized paragraph laid out as a single `Text`.
const int _paragraphPieceCodeUnits = 2000;

/// One list item of a lazily built document.
typedef _DocumentItem = ({MarkdownBlock block, double spacing, int codeIndex});

/// A whole markdown document as a scrolling list whose blocks build lazily.
class _MarkdownDocument extends StatefulWidget {
  const _MarkdownDocument({
    required this.source,
    required this.maxWidth,
    required this.padding,
    this.controller,
    this.listKey,
  });

  final String source;
  final double maxWidth;
  final EdgeInsets padding;
  final ScrollController? controller;
  final Key? listKey;

  @override
  State<_MarkdownDocument> createState() => _MarkdownDocumentState();
}

class _MarkdownDocumentState extends State<_MarkdownDocument>
    with _MarkdownBlockBuilder<_MarkdownDocument> {
  String? _source;
  List<_DocumentItem> _items = const [];

  @override
  Widget build(BuildContext context) {
    final source = widget.source;
    // Parsed once per text, not per build: a header tap must not re-parse a
    // megabyte of markdown.
    if (!identical(source, _source) && source != _source) {
      _items = _documentItems(parseTranscriptMarkdown(source));
      _source = source;
    }
    final theme = Theme.of(context);
    final baseStyle = theme.textTheme.bodyMedium ?? const TextStyle();
    return ListView.builder(
      key: widget.listKey,
      controller: widget.controller,
      padding: widget.padding,
      itemCount: _items.length,
      itemBuilder: (context, index) {
        final item = _items[index];
        final block = item.block;
        return Align(
          alignment: Alignment.topCenter,
          child: ConstrainedBox(
            constraints: BoxConstraints(maxWidth: widget.maxWidth),
            child: Padding(
              padding: EdgeInsets.only(top: item.spacing),
              child: SizedBox(
                width: double.infinity,
                child: JoinedSelection.row(
                  child: _MarkdownBlockSelection(
                    owner: this,
                    read: () => (block: block, source: source),
                    scrolls: block is MarkdownTable,
                    child: block is MarkdownCodeBlock
                        ? _MonospaceDetailSection(
                            sourceId: '${item.codeIndex}',
                            keyPrefix: _MarkdownBody.codeBlockKeyPrefix,
                            text: block.code,
                            codeLanguage: block.language,
                            cacheHighlight: block.closed,
                          )
                        : _buildBlock(context, theme, baseStyle, block),
                  ),
                ),
              ),
            ),
          ),
        );
      },
    );
  }

  /// One item per block, with an oversized paragraph cut into pieces.
  ///
  /// Only a paragraph past the inline scan limit is cut. Such a paragraph is
  /// already one unstyled run (the parser skips inline markup above that
  /// length), so cutting it changes where it wraps and nothing else.
  List<_DocumentItem> _documentItems(List<MarkdownBlock> blocks) {
    final items = <_DocumentItem>[];
    var codeIndex = 0;
    for (var i = 0; i < blocks.length; i++) {
      final block = blocks[i];
      final spacing = i == 0 ? 0.0 : _spacingBefore(block);
      if (block is MarkdownParagraph &&
          block.spans.fold<int>(0, (sum, span) => sum + span.text.length) >
              transcriptMarkdownInlineScanLimit) {
        var first = true;
        for (final piece in _paragraphPieces(block.spans)) {
          items.add((
            block: MarkdownParagraph(piece),
            spacing: first ? spacing : 0,
            codeIndex: codeIndex,
          ));
          first = false;
        }
        continue;
      }
      items.add((block: block, spacing: spacing, codeIndex: codeIndex));
      if (block is MarkdownCodeBlock) codeIndex++;
    }
    return items;
  }

  /// Cuts [spans] into pieces of at most [_paragraphPieceCodeUnits], at the
  /// last whitespace in a piece's final fifth when there is one.
  static Iterable<List<MarkdownInline>> _paragraphPieces(
    List<MarkdownInline> spans,
  ) sync* {
    var piece = <MarkdownInline>[];
    var room = _paragraphPieceCodeUnits;
    for (final span in spans) {
      var text = span.text;
      while (text.isNotEmpty) {
        if (room == 0) {
          yield piece;
          piece = <MarkdownInline>[];
          room = _paragraphPieceCodeUnits;
        }
        if (text.length <= room) {
          piece.add(_withText(span, text));
          room -= text.length;
          break;
        }
        var cut = room;
        final floor = room - _paragraphPieceCodeUnits ~/ 5;
        for (var j = room; j > floor && j > 0; j--) {
          final unit = text.codeUnitAt(j - 1);
          if (unit == 0x20 || unit == 0x09 || unit == 0x0A) {
            cut = j;
            break;
          }
        }
        final last = text.codeUnitAt(cut - 1);
        if (cut > 1 && last >= 0xD800 && last <= 0xDBFF) cut--;
        piece.add(_withText(span, text.substring(0, cut)));
        yield piece;
        piece = <MarkdownInline>[];
        room = _paragraphPieceCodeUnits;
        text = text.substring(cut);
      }
    }
    if (piece.isNotEmpty) yield piece;
  }

  static MarkdownInline _withText(MarkdownInline span, String text) =>
      MarkdownInline(
        text,
        bold: span.bold,
        italic: span.italic,
        code: span.code,
        strikethrough: span.strikethrough,
        href: span.href,
        isTarget: span.isTarget,
      );
}

/// A tappable http(s) link rendered inline via a [WidgetSpan].
///
/// Shares [_TranscriptLinkBase] with the workspace file link, so both kinds
/// carry the same `Semantics(link: true)`, focus traversal, and Enter/Space
/// activation — the accessibility contract is one widget, not two that can
/// drift. The actual open is delegated to [transcriptLinkOpener], which the app
/// wires to a launcher, so the render layer stays dependency-free.
///
/// Flutter scales a [WidgetSpan]'s child to the text around it, so the label
/// must not apply the text scale again: it drew links larger than their
/// sentence at every size but Standard.
class _TranscriptLink extends StatelessWidget {
  const _TranscriptLink({
    required this.uri,
    required this.text,
    required this.style,
    required this.showGlyph,
  });

  final Uri uri;
  final String text;
  final TextStyle style;

  /// Whether the outward arrow follows this run.
  final bool showGlyph;

  @override
  Widget build(BuildContext context) {
    return _TranscriptLinkBase(
      semanticsLabel: AppLocalizations.of(
        context,
      ).transcriptWebLinkSemantics(uri.toString()),
      tooltip: uri.toString(),
      onActivate: () => transcriptLinkOpener?.call(uri),
      child: _TranscriptLinkLabel(
        text: text,
        style: style,
        glyph: showGlyph ? Icons.arrow_outward : null,
        glyphSize: style.fontSize ?? 14,
        glyphLeads: false,
        textScaler: TextScaler.noScaling,
      ),
    );
  }
}

/// One list row: the indent of its level, a marker column, wrapped content.
class _MarkdownListRow extends StatelessWidget {
  const _MarkdownListRow({
    required this.item,
    required this.digits,
    required this.markerStyle,
    required this.child,
  });

  /// Levels past this draw no further in, so a narrow row keeps its text.
  static const int _maxIndentLevels = 6;

  final MarkdownListItem item;

  /// Digits in the list's widest ordinal.
  final int digits;

  final TextStyle markerStyle;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    // Sized from the scaled text: a fixed column wrapped `10.` onto two lines
    // at larger text sizes.
    final em = MediaQuery.textScalerOf(
      context,
    ).scale(markerStyle.fontSize ?? 14);
    final level = em * 1.6;
    final checked = item.checked;
    return Padding(
      padding: EdgeInsets.only(
        left: level * math.min(item.depth, _maxIndentLevels),
        bottom: 4,
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (item.marker.isNotEmpty)
            SizedBox(
              width: math.max(level, em * (0.6 * digits + 0.9)),
              child: Text(
                item.marker,
                style: markerStyle,
                softWrap: false,
                overflow: TextOverflow.visible,
              ),
            ),
          if (checked != null)
            SizedBox(
              width: level,
              height: em * (markerStyle.height ?? 1.2),
              child: Align(
                alignment: Alignment.centerLeft,
                child: Semantics(
                  checked: checked,
                  child: Icon(
                    checked ? Icons.check_box : Icons.check_box_outline_blank,
                    size: em * 1.15,
                    color: markerStyle.color,
                  ),
                ),
              ),
            ),
          Expanded(child: child),
        ],
      ),
    );
  }
}
