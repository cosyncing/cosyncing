import 'dart:math' as math;
import 'dart:typed_data';
import 'package:cosyncing_client/src/design/app_fonts.dart';

import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_renderers.dart';
import 'package:cosyncing_client/src/features/sessions/renderers/transcript_code_highlighter.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/session_quote.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';

/// The monospace style every line-oriented renderer shares.
///
/// Fixed at 12pt with a 1.5 line height rather than inherited, because the
/// gutter, the item extent and the measured content width all have to agree
/// with it exactly.
TextStyle fileSourceCodeStyle(BuildContext context) {
  final theme = Theme.of(context);
  return (theme.textTheme.bodySmall ?? const TextStyle(fontSize: 12)).copyWith(
    fontFamily: kMonoFontFamily,
    fontFamilyFallback: kMonoFontFallback,
    height: 1.5,
    fontSize: 12,
  );
}

/// The fixed row height for one unwrapped line.
double fileSourceLineExtent(BuildContext context) {
  final style = fileSourceCodeStyle(context);
  final scaled = MediaQuery.textScalerOf(context).scale(style.fontSize!);
  return (scaled * 1.5).ceilToDouble();
}

/// Width of the absolute line-number gutter.
const double fileSourceGutterWidth = 48;

/// The longest run of one source line laid out as a single row.
///
/// A `Text` shapes its whole run on every layout, and an unwrapped row is as
/// wide as its text. A page carrying its screenshots inline arrived as one
/// 876,379-character line: a single paragraph about six million pixels wide
/// unwrapped, or eleven thousand visual lines wrapped, re-shaped on every
/// layout. Above this length a line continues on the rows below it — the
/// gutter numbers only its first row — so no layout holds more than this,
/// whatever the file. Ordinary source never reaches it and lays out exactly
/// as before. VS Code stops rendering a line at ten times this; a row here
/// stays scrollable and selectable instead of being cut.
const int fileSourceRowCodeUnits = 1000;

/// How a file's lines map onto display rows.
///
/// Built once per lines list and kept beside it, so the rebuilds a header
/// tap or a scroll-driven `setState` cause do not re-scan a 2 MB file. When
/// no line exceeds [fileSourceRowCodeUnits] — nearly every file — rows are
/// lines and nothing is allocated.
final class FileSourceRows {
  FileSourceRows._(this._lines, this._rowLine, this._rowStart, this._lineRow);

  /// The rows for [lines], memoised on the list itself.
  factory FileSourceRows.of(List<String> lines) =>
      _cache[lines] ??= FileSourceRows._build(lines);

  factory FileSourceRows._build(List<String> lines) {
    var rows = 0;
    for (final line in lines) {
      rows += _rowCount(line);
    }
    if (rows == lines.length) {
      return FileSourceRows._(lines, null, null, null);
    }
    final rowLine = Int32List(rows);
    final rowStart = Int32List(rows);
    final lineRow = Int32List(lines.length);
    var row = 0;
    for (var i = 0; i < lines.length; i++) {
      lineRow[i] = row;
      final line = lines[i];
      var start = 0;
      do {
        rowLine[row] = i;
        rowStart[row] = start;
        row++;
        start = _rowEnd(line, start);
      } while (start < line.length);
    }
    return FileSourceRows._(lines, rowLine, rowStart, lineRow);
  }

  static final Expando<FileSourceRows> _cache = Expando('fileSourceRows');

  final List<String> _lines;
  final Int32List? _rowLine;
  final Int32List? _rowStart;
  final Int32List? _lineRow;

  /// Width memo, valid for [_widthKey].
  Object? _widthKey;
  double _width = 0;

  /// Span memo for the line whose rows are being built.
  ({Object? key, List<InlineSpan>? spans}) _spanMemo = (key: null, spans: null);

  /// Number of display rows.
  int get length => _rowLine?.length ?? _lines.length;

  /// Whether every line is exactly one row.
  bool get isIdentity => _rowLine == null;

  /// 0-based source line that [row] belongs to.
  int lineOf(int row) => _rowLine?[row] ?? row;

  /// Code-unit offset in its line where [row] starts.
  int startOf(int row) => _rowStart?[row] ?? 0;

  /// Code-unit offset in its line where [row] ends.
  int endOf(int row) {
    final rowLine = _rowLine;
    if (rowLine == null) return _lines[row].length;
    final next = row + 1;
    return next < rowLine.length && rowLine[next] == rowLine[row]
        ? _rowStart![next]
        : _lines[rowLine[row]].length;
  }

  /// First display row of 0-based source [line].
  int firstRowOf(int line) => _lineRow?[line] ?? line;

  /// The text [row] shows. The line itself when it is a single row.
  String textOf(int row) {
    final line = _lines[lineOf(row)];
    final start = startOf(row);
    final end = endOf(row);
    return start == 0 && end == line.length ? line : line.substring(start, end);
  }

  static int _rowCount(String line) {
    if (line.length <= fileSourceRowCodeUnits) return 1;
    var rows = 0;
    var start = 0;
    do {
      rows++;
      start = _rowEnd(line, start);
    } while (start < line.length);
    return rows;
  }

  /// Ends a row on a code-point boundary: never between a surrogate pair.
  static int _rowEnd(String line, int start) {
    var end = start + fileSourceRowCodeUnits;
    if (end >= line.length) return line.length;
    final unit = line.codeUnitAt(end - 1);
    if (unit >= 0xD800 && unit <= 0xDBFF) end--;
    return end;
  }
}

/// Width of the widest of [lines] as they will actually paint.
///
/// The character-count estimate — `length × advance` — is exact for ASCII in a
/// monospace face and wrong by roughly 2x for anything the font falls back on:
/// CJK, emoji. That is not cosmetic. Each line is a `maxLines: 1,
/// softWrap: false` `Text` inside a box of exactly this width, and the
/// horizontal scroll extent is this width too, so an underestimate clips the
/// tail of the line and no amount of scrolling brings it back. One Chinese
/// comment in a source file is enough to lose the end of its longest line.
///
/// Still not 20k `TextPainter` layouts: [measure] is called only for lines
/// carrying a code unit outside ASCII, and the estimate stands for the rest.
/// A file with no wide glyph measures nothing at all.
///
/// [measure] is a parameter rather than a `TextPainter` inside this function
/// for one reason: `flutter_test` runs on a font where every glyph has the
/// same advance, CJK included, so a test that paints cannot tell this rule
/// from the estimate it replaced. Passing the measurement in lets the rule —
/// and which lines reach it — be tested on any font.
double fileSourceContentWidth({
  required Iterable<String> lines,
  required double advance,
  required double Function(String line) measure,
}) {
  var widest = 0.0;
  for (final line in lines) {
    if (!_needsMeasuring(line)) {
      final estimated = line.length * advance;
      if (estimated > widest) widest = estimated;
      continue;
    }
    final measured = measure(line);
    if (measured > widest) widest = measured;
  }
  return widest;
}

/// Whether [line] holds a glyph the monospace advance cannot stand in for.
///
/// Plain ASCII is exact in a monospace face. Everything else — a wide CJK
/// glyph, an emoji, a combining mark that takes no width at all — comes from a
/// fallback font whose advance is its own business.
bool _needsMeasuring(String line) {
  for (final unit in line.codeUnits) {
    if (unit > 0x7f) return true;
  }
  return false;
}

/// Styles one line of source.
///
/// Returning null renders the line as one plain run — which is what the plain
/// and log renderers do, and what a code renderer falls back to when the
/// highlighter declines.
typedef FileSourceSpanBuilder =
    List<InlineSpan>? Function(int index, TextStyle base);

/// Styles lines as [highlighter] reads them, or null when it declined.
FileSourceSpanBuilder? codeSpanBuilder(
  TranscriptCodeLineHighlighter? highlighter,
  AppTokens tokens,
) => highlighter == null || highlighter.declined != null
    ? null
    : (index, base) => [
        for (final token in highlighter.tokensFor(index))
          TextSpan(
            text: token.text,
            style: transcriptCodeStyle(base, token.kind, tokens),
          ),
      ];

/// The host's line body: absolute gutter, one horizontal axis, optional wrap.
///
/// Shared rather than per-renderer because five behaviours have to be identical
/// across renderers or the difference is a visible defect — the pinned gutter,
/// the single horizontal axis, wrap, the anchor reveal and scroll restore. A
/// renderer supplies only how a line is styled.
class FileSourceBody extends StatelessWidget {
  /// Builds the body for [lines].
  const FileSourceBody({
    required this.lines,
    required this.surface,
    required this.tokens,
    super.key,
    this.anchorLine,
    this.spanBuilder,
  });

  /// The file's lines, already split.
  final List<String> lines;

  /// The host's controllers and wrap state.
  final FileSourceSurface surface;

  /// Resolved design tokens.
  final AppTokens tokens;

  /// 1-based line the mention carried, when the broker delivered it.
  final int? anchorLine;

  /// Styles one line, or null for plain text throughout.
  final FileSourceSpanBuilder? spanBuilder;

  Widget _row(FileSourceRows rows, int row, TextStyle style, bool wrap) {
    final spans = _marked(rows, row, _rowSpans(rows, row, style));
    return _SourceRow(
      row: row,
      child: spans == null
          ? Text(
              rows.textOf(row),
              style: style,
              softWrap: wrap,
              maxLines: wrap ? null : 1,
            )
          : Text.rich(
              TextSpan(style: style, children: spans),
              softWrap: wrap,
              maxLines: wrap ? null : 1,
            ),
    );
  }

  /// [spans] of [row] with what the search found on a mark.
  List<InlineSpan>? _marked(
    FileSourceRows rows,
    int row,
    List<InlineSpan>? spans,
  ) {
    final from = rows.startOf(row);
    final to = rows.endOf(row);
    final found = surface.matches
        .inLine(rows.lineOf(row))
        .where((match) => match.end > from && match.start < to)
        .toList(growable: false);
    if (found.isEmpty) return spans;
    final out = <InlineSpan>[];
    var at = from;
    for (final span in spans ?? [TextSpan(text: rows.textOf(row))]) {
      if (span is! TextSpan || span.children != null) return spans;
      final text = span.text ?? '';
      final start = at;
      at += text.length;
      // The pieces of this run: up to a match, the match, and on.
      var done = start;
      for (final match in found) {
        final left = math.max(done, math.min(match.start, at));
        final right = math.max(left, math.min(match.end, at));
        if (right == left) continue;
        if (left > done) {
          out.add(
            TextSpan(
              text: text.substring(done - start, left - start),
              style: span.style,
            ),
          );
        }
        final current = match == surface.matches.current;
        out.add(
          TextSpan(
            text: text.substring(left - start, right - start),
            style: (span.style ?? const TextStyle()).copyWith(
              color: current ? tokens.surface : tokens.textPrimary,
              backgroundColor: current
                  ? tokens.accent
                  : tokens.accent.withValues(alpha: .2),
            ),
          ),
        );
        done = right;
      }
      if (done < at) {
        out.add(
          TextSpan(text: text.substring(done - start), style: span.style),
        );
      }
    }
    return out;
  }

  /// The styled runs of [row]: its line's runs, cut to the row's range.
  ///
  /// A long line's rows are built one after another as they scroll in, so
  /// the line's runs are kept for the next row rather than re-lexed per row.
  List<InlineSpan>? _rowSpans(FileSourceRows rows, int row, TextStyle style) {
    final builder = spanBuilder;
    if (builder == null) return null;
    final line = rows.lineOf(row);
    if (rows.isIdentity) return builder(line, style);
    final key = (builder, line, style);
    if (rows._spanMemo.key != key) {
      rows._spanMemo = (key: key, spans: builder(line, style));
    }
    final spans = rows._spanMemo.spans;
    if (spans == null) return null;
    final start = rows.startOf(row);
    final end = rows.endOf(row);
    if (start == 0 && end == lines[line].length) return spans;
    final out = <InlineSpan>[];
    var offset = 0;
    for (final span in spans) {
      // Only plain runs can be cut; anything else renders the row unstyled
      // rather than guessing at its length.
      if (span is! TextSpan || span.children != null) return null;
      final text = span.text ?? '';
      final from = offset;
      offset += text.length;
      if (offset <= start || from >= end) continue;
      out.add(
        TextSpan(
          text: text.substring(
            math.max(start, from) - from,
            math.min(end, offset) - from,
          ),
          style: span.style,
        ),
      );
    }
    return out;
  }

  Widget _gutter(
    FileSourceRows rows,
    int row,
    int? anchor,
    TextStyle style,
    double extent,
  ) {
    final line = rows.lineOf(row);
    return FileSourceGutterCell(
      number: line + 1,
      continuation: rows.startOf(row) > 0,
      anchored: line + 1 == anchor,
      tokens: tokens,
      style: style,
      height: extent,
    );
  }

  @override
  Widget build(BuildContext context) {
    final style = fileSourceCodeStyle(context);
    final extent = fileSourceLineExtent(context);
    final anchor = anchorLine;
    final rows = FileSourceRows.of(lines);

    // Wrapped mode has no horizontal axis to pin a gutter against, and rows
    // stop being uniform, so it is a different layout rather than a flag on
    // this one: one list, gutter top-aligned beside its wrapped block.
    if (surface.wrap) {
      return _SourceSelection(
        rows: rows,
        path: surface.path,
        child: ListView.builder(
          key: const Key('file-viewer-lines'),
          controller: surface.vertical,
          padding: const EdgeInsets.only(top: 8, bottom: 16),
          itemCount: rows.length,
          itemBuilder: (context, index) => Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              // Non-wrap keeps the gutter outside the `SelectionArea` as a
              // sibling; wrapped rows cannot, because the number has to sit
              // beside its own wrapped block. Without this the drag that
              // copies two wrapped lines also copies the two line numbers
              // between them, and the pane's rule is that a drag copies
              // source and not chrome.
              SelectionContainer.disabled(
                child: _gutter(rows, index, anchor, style, extent),
              ),
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.only(right: 16),
                  child: _row(rows, index, style, true),
                ),
              ),
            ],
          ),
        ),
      );
    }

    final contentWidth = _contentWidth(context, style, rows) + 16;

    // One vertical bar at the side of the pane. The two lists would each draw
    // their own, beside the numbers and at the end of the longest line.
    return Scrollbar(
      controller: surface.vertical,
      notificationPredicate: (notification) =>
          notification.metrics.axis == Axis.vertical,
      child: ScrollConfiguration(
        behavior: ScrollConfiguration.of(context).copyWith(scrollbars: false),
        child: _lines(rows, anchor, style, extent, contentWidth),
      ),
    );
  }

  Widget _lines(
    FileSourceRows rows,
    int? anchor,
    TextStyle style,
    double extent,
    double contentWidth,
  ) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        // Pinned: outside the horizontal viewport entirely, so it cannot
        // scroll sideways. It follows the body vertically through the host's
        // gutter controller.
        SizedBox(
          width: fileSourceGutterWidth,
          child: ListView.builder(
            key: const Key('file-viewer-gutter'),
            controller: surface.gutter,
            physics: const NeverScrollableScrollPhysics(),
            itemExtent: extent,
            padding: const EdgeInsets.only(top: 8, bottom: 16),
            itemCount: rows.length,
            itemBuilder: (context, index) =>
                _gutter(rows, index, anchor, style, extent),
          ),
        ),
        Expanded(
          child: _SourceSelection(
            rows: rows,
            path: surface.path,
            child: Scrollbar(
              controller: surface.horizontal,
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                controller: surface.horizontal,
                child: SizedBox(
                  key: const Key('file-viewer-content'),
                  width: math.max(contentWidth, 1),
                  child: ListView.builder(
                    key: const Key('file-viewer-lines'),
                    controller: surface.vertical,
                    itemExtent: extent,
                    padding: const EdgeInsets.only(top: 8, bottom: 16),
                    itemCount: rows.length,
                    itemBuilder: (context, index) => Align(
                      alignment: Alignment.centerLeft,
                      child: _row(rows, index, style, false),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }

  double _contentWidth(
    BuildContext context,
    TextStyle style,
    FileSourceRows rows,
  ) {
    final direction = Directionality.of(context);
    final scaler = MediaQuery.textScalerOf(context);
    final key = (style, scaler, direction);
    if (rows._widthKey == key) return rows._width;
    final painter = TextPainter(
      textDirection: direction,
      textScaler: scaler,
      maxLines: 1,
    );
    final width = fileSourceContentWidth(
      lines: rows.isIdentity
          ? lines
          : [for (var row = 0; row < rows.length; row++) rows.textOf(row)],
      advance: _monospaceAdvance(context, style),
      measure: (line) {
        painter
          ..text = TextSpan(text: line, style: style)
          ..layout();
        return painter.width;
      },
    );
    painter.dispose();
    rows
      .._widthKey = key
      .._width = width;
    return width;
  }

  double _monospaceAdvance(BuildContext context, TextStyle style) {
    final painter = TextPainter(
      text: TextSpan(text: '0', style: style),
      textDirection: Directionality.of(context),
      textScaler: MediaQuery.textScalerOf(context),
    )..layout();
    final width = painter.width;
    painter.dispose();
    return width;
  }
}

/// Tells the selection which row a piece of text is.
class _SourceRow extends InheritedWidget {
  const _SourceRow({required this.row, required super.child});

  final int row;

  @override
  bool updateShouldNotify(_SourceRow oldWidget) => row != oldWidget.row;
}

/// Source that can be selected, copied with its line breaks, and quoted with
/// its line numbers.
class _SourceSelection extends StatefulWidget {
  const _SourceSelection({
    required this.rows,
    required this.path,
    required this.child,
  });

  final FileSourceRows rows;
  final String path;
  final Widget child;

  @override
  State<_SourceSelection> createState() => _SourceSelectionState();
}

class _SourceSelectionState extends State<_SourceSelection> {
  late final _delegate = _SourceSelectionDelegate(() => widget.rows);

  @override
  void dispose() {
    _delegate.dispose();
    super.dispose();
  }

  String? _quote() {
    final selected = _delegate.read();
    if (selected == null) return null;
    final (:first, :last, :text) = selected;
    final lines = first == last ? '$first' : '$first-$last';
    return '${widget.path}:$lines\n$text';
  }

  @override
  Widget build(BuildContext context) => SelectionArea(
    contextMenuBuilder: (_, selection) =>
        AdaptiveTextSelectionToolbar.buttonItems(
          anchors: selection.contextMenuAnchors,
          buttonItems: [
            ...selection.contextMenuButtonItems,
            ?SessionQuoteScope.menuItem(context, selection, _quote()),
          ],
        ),
    child: SelectionContainer(delegate: _delegate, child: widget.child),
  );
}

class _SourceSelectionDelegate extends StaticSelectionContainerDelegate {
  _SourceSelectionDelegate(this._rows);

  final FileSourceRows Function() _rows;

  /// The selected part of every row on screen. The scroll views between here
  /// and the rows pass their text on as one run.
  Iterable<({int row, String text})> _selected(
    Iterable<Selectable> pieces,
  ) sync* {
    for (final piece in pieces) {
      if (piece case final State<SelectionContainer> text when text.mounted) {
        final row = text.context
            .getInheritedWidgetOfExactType<_SourceRow>()
            ?.row;
        if (row != null) {
          // A selection that starts at the end of a line touches it with
          // nothing: that line is not part of it.
          final selected = piece.getSelectedContent()?.plainText ?? '';
          if (selected.isNotEmpty) yield (row: row, text: selected);
        } else if (text.widget.delegate
            case final MultiSelectableSelectionContainerDelegate scroll) {
          yield* _selected(scroll.selectables);
        }
      }
    }
  }

  /// The selected text with its first and last line, counted from 1.
  ({int first, int last, String text})? read() {
    final selected = {
      for (final (:row, :text) in _selected(selectables)) row: text,
    };
    if (selected.isEmpty) return null;
    final rows = _rows();
    final first = selected.keys.reduce(math.min);
    final last = selected.keys.reduce(math.max);
    final text = StringBuffer();
    for (var row = first; row <= last; row++) {
      if (row > first && rows.startOf(row) == 0) text.write('\n');
      // An empty line has nothing to select, and is selected all the same.
      text.write(selected[row] ?? rows.textOf(row));
    }
    return (
      first: rows.lineOf(first) + 1,
      last: rows.lineOf(last) + 1,
      text: text.toString(),
    );
  }

  @override
  SelectedContent? getSelectedContent() => switch (read()) {
    (first: _, last: _, :final text) => SelectedContent(plainText: text),
    null => null,
  };
}

/// One absolute line number.
///
/// The anchor reveal lives entirely here: an `accent` number and a 2dp accent
/// edge. There is deliberately no row wash — `accentSurface` cannot sit behind
/// highlighted code without dropping syntax tokens under the 4.5:1 bar the
/// theme sweep enforces (`accent_surface_token_test.dart` carries the numbers).
class FileSourceGutterCell extends StatelessWidget {
  /// Draws the number for one line.
  const FileSourceGutterCell({
    required this.number,
    required this.anchored,
    required this.tokens,
    required this.style,
    required this.height,
    this.continuation = false,
    super.key,
  });

  /// 1-based absolute line number.
  final int number;

  /// A later row of a line too long for one: no number, so the gutter keeps
  /// counting source lines, and the anchor edge continues unkeyed.
  final bool continuation;

  /// Whether this line is the one the mention carried.
  final bool anchored;

  /// Resolved design tokens.
  final AppTokens tokens;

  /// The shared monospace style.
  final TextStyle style;

  /// Row height, matching the body's item extent.
  final double height;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: fileSourceGutterWidth,
      height: height,
      child: Row(
        children: [
          Expanded(
            child: Padding(
              padding: const EdgeInsets.only(right: 12),
              child: Align(
                alignment: Alignment.centerRight,
                child: Text(
                  continuation ? '' : '$number',
                  key: anchored && !continuation
                      ? const Key('file-viewer-anchor-number')
                      : null,
                  maxLines: 1,
                  style: style.copyWith(
                    color: anchored ? tokens.accent : tokens.textTertiary,
                    fontWeight: anchored ? FontWeight.w600 : FontWeight.normal,
                  ),
                ),
              ),
            ),
          ),
          Container(
            key: anchored && !continuation
                ? const Key('file-viewer-anchor-edge')
                : null,
            width: 2,
            color: anchored ? tokens.accent : Colors.transparent,
          ),
        ],
      ),
    );
  }
}
