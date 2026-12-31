/// Dependency-free parser for the markdown subset that agent transcripts emit.
///
/// Scope deliberately matches what the PoC surface renders (`apps/poc-ui`):
/// headings, nested bullet/ordered/task lists, fenced code, blockquotes,
/// thematic breaks, GitHub-style pipe tables, and the inline set (bold, italic,
/// inline code, strikethrough, links).
///
/// The parser never throws. Malformed input (unterminated fences, unbalanced
/// emphasis, stray brackets, a table header with no delimiter row) degrades to
/// literal text rather than failing, so a mid-stream agent chunk can always be
/// rendered.
library;

// Only for `@immutable`; the parser itself has no Flutter dependency and its
// tests run without a widget binding.
import 'package:flutter/foundation.dart';

/// One styled inline run of text.
///
/// Runs are flat: nested emphasis is resolved into a single run carrying every
/// applicable flag, so `**bold *and italic* **` yields a run with both set.
@immutable
class MarkdownInline {
  /// Creates an inline run.
  const MarkdownInline(
    this.text, {
    this.bold = false,
    this.italic = false,
    this.code = false,
    this.strikethrough = false,
    this.math = false,
    this.href,
    this.isTarget = false,
  });

  /// Literal text with all markers removed.
  final String text;

  /// Whether the run renders bold.
  final bool bold;

  /// Whether the run renders italic.
  final bool italic;

  /// Whether the run renders as inline code.
  final bool code;

  /// Whether the run renders struck through.
  final bool strikethrough;

  /// Whether the run is a formula. Its [text] keeps the dollar signs, so it
  /// reads as written wherever it cannot be drawn.
  final bool math;

  /// Link target when the run sits inside a link, otherwise null.
  final String? href;

  /// Whether this run spells out a link's target after its label, as in
  /// `label (path)`. A renderer that opens the target can leave it out.
  final bool isTarget;

  @override
  bool operator ==(Object other) =>
      other is MarkdownInline &&
      other.text == text &&
      other.bold == bold &&
      other.italic == italic &&
      other.code == code &&
      other.strikethrough == strikethrough &&
      other.math == math &&
      other.href == href &&
      other.isTarget == isTarget;

  @override
  int get hashCode => Object.hash(
    text,
    bold,
    italic,
    code,
    strikethrough,
    math,
    href,
    isTarget,
  );

  @override
  String toString() {
    final flags = <String>[
      if (bold) 'bold',
      if (italic) 'italic',
      if (code) 'code',
      if (strikethrough) 'strike',
      if (math) 'math',
      if (href != null) 'href=$href',
      if (isTarget) 'target',
    ];
    final suffix = flags.isEmpty ? '' : ', ${flags.join(',')}';
    return 'MarkdownInline("$text"$suffix)';
  }
}

/// The lines a block or list item was parsed from: offsets into its source as
/// [normalizeMarkdownNewlines] returns it, without the last line's newline.
typedef MarkdownSourceRange = ({int start, int end});

/// Base type for a block-level markdown node.
sealed class MarkdownBlock {
  const MarkdownBlock({this.source});

  /// Where this block was written. Null for one not parsed from a source.
  final MarkdownSourceRange? source;
}

/// A run of body text.
class MarkdownParagraph extends MarkdownBlock {
  /// Creates a paragraph.
  const MarkdownParagraph(this.spans, {super.source});

  /// Inline runs making up the paragraph.
  final List<MarkdownInline> spans;
}

/// An ATX heading (`#` through `######`).
class MarkdownHeading extends MarkdownBlock {
  /// Creates a heading of [level] 1-6.
  const MarkdownHeading(this.level, this.spans, {super.source});

  /// Heading level as authored, clamped to 1-6.
  final int level;

  /// Inline runs making up the heading text.
  final List<MarkdownInline> spans;
}

/// A list, with nested items kept in reading order.
class MarkdownList extends MarkdownBlock {
  /// Creates a list.
  const MarkdownList(this.items, {super.source});

  /// Every item, nested ones included; [MarkdownListItem.depth] nests them.
  final List<MarkdownListItem> items;
}

/// One item of a [MarkdownList].
@immutable
class MarkdownListItem {
  /// Creates a list item.
  const MarkdownListItem(
    this.spans, {
    this.depth = 0,
    this.ordinal,
    this.checked,
    this.source,
  });

  /// Inline runs making up the item. A `\n` separates authored lines.
  final List<MarkdownInline> spans;

  /// Nesting level, zero for the outermost items.
  final int depth;

  /// The rendered number of an ordered item, null for a bullet.
  final int? ordinal;

  /// Whether a task item (`- [ ]` or `- [x]`) is done; null for other items.
  final bool? checked;

  /// Where this item was written, nested items not included. Not part of
  /// equality: an item that only moved still draws the same.
  final MarkdownSourceRange? source;

  /// The text drawn in the marker column. Empty where a checkbox is drawn in
  /// place of the bullet.
  String get marker => ordinal != null
      ? '$ordinal.'
      : checked == null
      ? '•'
      : '';

  @override
  bool operator ==(Object other) =>
      other is MarkdownListItem &&
      listEquals(other.spans, spans) &&
      other.depth == depth &&
      other.ordinal == ordinal &&
      other.checked == checked;

  @override
  int get hashCode =>
      Object.hash(Object.hashAll(spans), depth, ordinal, checked);
}

/// A fenced code block rendered as a monospace box.
class MarkdownCodeBlock extends MarkdownBlock {
  /// Creates a code block.
  const MarkdownCodeBlock(
    this.code, {
    this.language = '',
    this.closed = true,
    super.source,
  });

  /// Raw code text with the trailing newline trimmed.
  final String code;

  /// Info string after the opening fence, empty when absent.
  final String language;

  /// Whether a closing fence was found. False for mid-stream chunks.
  final bool closed;
}

/// A formula on lines of its own: between `$$`, or in a fence marked `math`.
class MarkdownFormula extends MarkdownBlock {
  /// Creates a formula.
  const MarkdownFormula(this.tex, {required this.written, super.source});

  /// The LaTeX alone.
  final String tex;

  /// The formula as it was written, for when it cannot be drawn.
  final String written;
}

/// A `>` quoted block.
class MarkdownBlockquote extends MarkdownBlock {
  /// Creates a blockquote.
  const MarkdownBlockquote(this.spans, {super.source});

  /// Inline runs making up the quoted text.
  final List<MarkdownInline> spans;
}

/// A horizontal rule.
class MarkdownThematicBreak extends MarkdownBlock {
  /// Creates a thematic break.
  const MarkdownThematicBreak({super.source});
}

/// Per-column horizontal alignment for a [MarkdownTable], read from the
/// delimiter row (`:--` left, `--:` right, `:-:` center, `---` unspecified).
enum MarkdownTableAlignment {
  /// No alignment marker (`---`); the renderer falls back to left.
  none,

  /// Left-aligned column (`:--`).
  left,

  /// Center-aligned column (`:-:`).
  center,

  /// Right-aligned column (`--:`).
  right,
}

/// A GitHub-style pipe table.
///
/// A table is only recognized when a header row is immediately followed by a
/// valid delimiter row (`|---|:--:|`) whose cell count matches the header;
/// otherwise the lines stay paragraph text. Body rows are normalized to the
/// header's column count (extra cells dropped, missing cells filled empty), so
/// a ragged table never throws and never renders a jagged grid.
class MarkdownTable extends MarkdownBlock {
  /// Creates a table from its header, per-column alignments, and body rows.
  const MarkdownTable(
    this.header,
    this.alignments,
    this.rows, {
    super.source,
  });

  /// Header cells, one inline run list per column.
  final List<List<MarkdownInline>> header;

  /// Alignment per column; always the same length as [header].
  final List<MarkdownTableAlignment> alignments;

  /// Body rows; each row has exactly [header] `.length` cells.
  final List<List<List<MarkdownInline>>> rows;

  /// Column count, taken from the header.
  int get columnCount => header.length;
}

final RegExp _headingPattern = RegExp(r'^ {0,3}(#{1,6})\s+(.*)$');
final RegExp _fencePattern = RegExp(r'^ {0,3}(`{3,}|~{3,})\s*([\w+#.\-]*)\s*$');

/// A fence at any indentation, for code that belongs to a list item.
final RegExp _indentedFencePattern = RegExp(
  r'^\s*(`{3,}|~{3,})\s*([\w+#.\-]*)\s*$',
);
final RegExp _thematicBreakPattern = RegExp(r'^ {0,3}([-*_])(\s*\1){2,}\s*$');
final RegExp _blockquotePattern = RegExp(r'^ {0,3}>\s?');
final RegExp _bulletPattern = RegExp(r'^ {0,3}[-*+]\s+');
final RegExp _orderedPattern = RegExp(r'^ {0,3}(\d{1,9})[.)]\s+');
final RegExp _blankPattern = RegExp(r'^\s*$');

/// A list marker at any indentation: its indent, and its number if ordered.
final RegExp _listMarkerPattern = RegExp(
  r'^([ \t]*)(?:[-*+]|(\d{1,9})[.)])\s+',
);

/// The checkbox opening a task item's text.
final RegExp _taskPattern = RegExp(r'^\[([ xX])\](?:\s+|$)');

/// One delimiter cell: at least one dash, with optional alignment colons.
final RegExp _tableDelimiterCellPattern = RegExp(r'^:?-+:?$');

/// [source] with every line end as `\n`, which is what the parser reads.
String normalizeMarkdownNewlines(String source) => source.contains('\r')
    ? source.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
    : source;

/// Offsets of the lines from [first] up to [next] in the text whose [lines]
/// start at [starts], without the blank lines that end them.
MarkdownSourceRange _sourceOf(
  List<String> lines,
  List<int> starts,
  int first,
  int next,
) {
  var last = next - 1;
  while (last > first && _blankPattern.hasMatch(lines[last])) {
    last--;
  }
  return (start: starts[first], end: starts[last] + lines[last].length);
}

/// Parses [source] into block nodes.
///
/// Returns an empty list for null, empty, or whitespace-only input. Input with
/// no markdown syntax comes back as a single [MarkdownParagraph] whose text is
/// byte-identical to the input, so plain messages are never altered.
List<MarkdownBlock> parseTranscriptMarkdown(String? source) {
  final text = source ?? '';
  if (text.trim().isEmpty) {
    return const [];
  }

  final lines = normalizeMarkdownNewlines(text).split('\n');
  final starts = List.filled(lines.length, 0);
  for (var line = 1; line < lines.length; line++) {
    starts[line] = starts[line - 1] + lines[line - 1].length + 1;
  }
  final blocks = <MarkdownBlock>[];
  var i = 0;
  // Whether only code blocks separate this line from a list above it.
  var underList = false;

  while (i < lines.length) {
    final line = lines[i];
    final first = i;

    if (blocks.isNotEmpty && blocks.last is! MarkdownCodeBlock) {
      underList = blocks.last is MarkdownList;
    }
    final fencePattern = underList ? _indentedFencePattern : _fencePattern;
    final fence = fencePattern.firstMatch(line);
    if (fence != null) {
      final marker = fence.group(1)!;
      final language = fence.group(2) ?? '';
      final indent = _indentWidth(line);
      final body = <String>[];
      var closed = false;
      i++;
      while (i < lines.length) {
        final candidate = lines[i];
        final closer = fencePattern.firstMatch(candidate);
        // A closing fence uses the same character and is at least as long.
        if (closer != null &&
            closer.group(1)![0] == marker[0] &&
            closer.group(1)!.length >= marker.length &&
            _indentWidth(candidate) <= indent + 3 &&
            (closer.group(2) ?? '').isEmpty) {
          closed = true;
          i++;
          break;
        }
        // Code indented with its fence is not indented code.
        body.add(_withoutIndent(candidate, indent));
        i++;
      }
      final source = _sourceOf(lines, starts, first, i);
      final code = body.join('\n');
      blocks.add(
        closed && language == 'math' && code.length <= markdownFormulaLimit
            ? MarkdownFormula(
                code,
                written: lines.sublist(first, i).join('\n'),
                source: source,
              )
            : MarkdownCodeBlock(
                code,
                language: language,
                closed: closed,
                source: source,
              ),
      );
      continue;
    }

    final formulaEnd = _formulaEnd(lines, i);
    if (formulaEnd != -1) {
      i = formulaEnd;
      final written = lines.sublist(first, i).join('\n').trim();
      blocks.add(
        MarkdownFormula(
          written.substring(2, written.length - 2).trim(),
          written: written,
          source: _sourceOf(lines, starts, first, i),
        ),
      );
      continue;
    }

    if (_blankPattern.hasMatch(line)) {
      i++;
      continue;
    }

    if (_thematicBreakPattern.hasMatch(line)) {
      i++;
      blocks.add(
        MarkdownThematicBreak(source: _sourceOf(lines, starts, first, i)),
      );
      continue;
    }

    final heading = _headingPattern.firstMatch(line);
    if (heading != null) {
      final level = heading.group(1)!.length;
      final spans = parseTranscriptMarkdownInline(heading.group(2));
      i++;
      blocks.add(
        MarkdownHeading(
          level,
          spans,
          source: _sourceOf(lines, starts, first, i),
        ),
      );
      continue;
    }

    if (_blockquotePattern.hasMatch(line)) {
      final buffer = <String>[];
      while (i < lines.length && _blockquotePattern.hasMatch(lines[i])) {
        buffer.add(lines[i].replaceFirst(_blockquotePattern, ''));
        i++;
      }
      blocks.add(
        MarkdownBlockquote(
          parseTranscriptMarkdownInline(buffer.join('\n')),
          source: _sourceOf(lines, starts, first, i),
        ),
      );
      continue;
    }

    if (_bulletPattern.hasMatch(line) || _orderedPattern.hasMatch(line)) {
      final parsed = _parseList(lines, starts, i);
      blocks.add(parsed.list);
      i = parsed.next;
      continue;
    }

    // Table: a header row immediately followed by a valid delimiter row.
    if (_tableStartsAt(lines, i)) {
      final header = _splitTableRow(line);
      final alignments = _parseDelimiterRow(lines[i + 1])!;
      final headerCells = [
        for (final cell in header) parseTranscriptMarkdownInline(cell),
      ];
      i += 2;
      final rows = <List<List<MarkdownInline>>>[];
      while (i < lines.length && !_startsNewBlock(lines[i])) {
        final cells = _splitTableRow(lines[i]);
        rows.add([
          for (var c = 0; c < headerCells.length; c++)
            parseTranscriptMarkdownInline(c < cells.length ? cells[c] : ''),
        ]);
        i++;
      }
      blocks.add(
        MarkdownTable(
          headerCells,
          alignments,
          rows,
          source: _sourceOf(lines, starts, first, i),
        ),
      );
      continue;
    }

    // Paragraph: run until a blank line or the start of another block.
    final buffer = <String>[];
    while (i < lines.length &&
        !_startsNewBlock(lines[i]) &&
        _formulaEnd(lines, i) == -1 &&
        !_tableStartsAt(lines, i)) {
      buffer.add(lines[i]);
      i++;
    }
    if (buffer.isEmpty) {
      // Defensive: never spin without consuming a line.
      buffer.add(lines[i]);
      i++;
    }
    blocks.add(
      MarkdownParagraph(
        parseTranscriptMarkdownInline(buffer.join('\n')),
        source: _sourceOf(lines, starts, first, i),
      ),
    );
  }

  return blocks;
}

/// Parses the list whose first marker is on [lines] at [start], and the index
/// of the first line after it.
///
/// Nesting is read leniently, from two columns past the parent's marker:
/// agents indent a child of `1.` by two spaces as often as by three.
({MarkdownList list, int next}) _parseList(
  List<String> lines,
  List<int> starts,
  int start,
) {
  final items = <MarkdownListItem>[];
  // The open levels, outermost first.
  final levels = <({int indent, int? ordinal})>[];
  final text = <String>[];
  var depth = 0;
  int? ordinal;
  bool? checked;
  // The open item's lines.
  var first = start;
  var next = start;

  void close() {
    if (levels.isEmpty) return;
    items.add(
      MarkdownListItem(
        parseTranscriptMarkdownInline(text.join('\n')),
        depth: depth,
        ordinal: ordinal,
        checked: checked,
        source: _sourceOf(lines, starts, first, next),
      ),
    );
    text.clear();
  }

  bool belongs(String line) => _indentWidth(line) >= levels.first.indent + 2;

  var i = start;
  while (i < lines.length) {
    final line = lines[i];
    if (_blankPattern.hasMatch(line)) {
      // A blank line ends the list unless the text after it is still indented
      // under an item.
      var after = i + 1;
      while (after < lines.length && _blankPattern.hasMatch(lines[after])) {
        after++;
      }
      if (after == lines.length || !belongs(lines[after])) break;
      i = after;
      continue;
    }
    if (_thematicBreakPattern.hasMatch(line) ||
        _indentedFencePattern.hasMatch(line)) {
      break;
    }

    final marker = _listMarkerPattern.firstMatch(line);
    if (marker == null) {
      if (_startsNewBlock(line) || _tableStartsAt(lines, i) || !belongs(line)) {
        break;
      }
      text.add(line.trimLeft());
      i++;
      next = i;
      continue;
    }

    final indent = _indentWidth(line);
    var level = levels.length;
    while (level > 0 && indent < levels[level - 1].indent + 2) {
      level--;
    }
    final sibling = level < levels.length ? levels[level] : null;
    final number = marker.group(2);
    // Outermost bullets and numbers are separate lists.
    if (level == 0 &&
        sibling != null &&
        (sibling.ordinal == null) != (number == null)) {
      break;
    }
    close();
    depth = level;
    final counted = sibling?.ordinal;
    ordinal = number == null
        ? null
        : counted == null
        ? int.parse(number)
        : counted + 1;
    levels
      ..removeRange(level, levels.length)
      ..add((indent: indent, ordinal: ordinal));
    var content = line.substring(marker.end);
    final task = _taskPattern.firstMatch(content);
    checked = task == null ? null : task.group(1) != ' ';
    if (task != null) content = content.substring(task.end);
    text.add(content);
    first = i;
    i++;
    next = i;
  }
  close();
  return (
    list: MarkdownList(items, source: _sourceOf(lines, starts, start, i)),
    next: i,
  );
}

/// Columns of leading whitespace in [line], with tabs stopping every four.
int _indentWidth(String line) {
  var width = 0;
  for (var i = 0; i < line.length; i++) {
    if (line[i] == ' ') {
      width++;
    } else if (line[i] == '\t') {
      width += 4 - width % 4;
    } else {
      break;
    }
  }
  return width;
}

/// [line] without its first [columns] of leading whitespace.
String _withoutIndent(String line, int columns) {
  var cut = 0;
  var width = 0;
  while (cut < line.length && width < columns) {
    if (line[cut] == ' ') {
      width++;
    } else if (line[cut] == '\t') {
      width += 4 - width % 4;
    } else {
      break;
    }
    cut++;
  }
  return line.substring(cut);
}

bool _startsNewBlock(String line) {
  return _blankPattern.hasMatch(line) ||
      _fencePattern.hasMatch(line) ||
      _thematicBreakPattern.hasMatch(line) ||
      _headingPattern.hasMatch(line) ||
      _blockquotePattern.hasMatch(line) ||
      _bulletPattern.hasMatch(line) ||
      _orderedPattern.hasMatch(line);
}

/// The longest formula that is drawn, in code units.
const int markdownFormulaLimit = 4096;

/// The line after the `$$` formula that starts at [lines] index [i], or -1
/// where none does. One that is not closed is text, as in the middle of a
/// reply that is still coming in.
int _formulaEnd(List<String> lines, int i) {
  final opening = lines[i].trim();
  if (!opening.startsWith(r'$$') || _indentWidth(lines[i]) > 3) return -1;
  var close = opening.indexOf(r'$$', 2);
  if (close != -1) {
    // Words after it make it part of a sentence.
    return close > 2 && close == opening.length - 2 ? i + 1 : -1;
  }
  var length = opening.length;
  for (var j = i + 1; j < lines.length; j++) {
    final line = lines[j].trimRight();
    length += line.length + 1;
    if (length > markdownFormulaLimit) return -1;
    close = line.indexOf(r'$$');
    if (close != -1) return close == line.length - 2 ? j + 1 : -1;
  }
  return -1;
}

/// A formula inside a line. No space inside its dollars and no digit after
/// them, so that prices are not taken for one.
final RegExp _inlineFormula = RegExp(
  r'\$(?![\s$])(?:\\.|[^$\n`\\])*?(?:\\.|[^\s$`\\])\$(?!\d)',
);

/// A `$$` formula that shares its lines with other text.
final RegExp _displayFormula = RegExp(r'\$\$[^$`]*[^$`\s][^$`]*\$\$');

/// Whether a pipe table begins at [lines] index [i]: a pipe-bearing header row
/// whose immediate successor is a delimiter row with the same column count.
bool _tableStartsAt(List<String> lines, int i) {
  if (i + 1 >= lines.length) {
    return false;
  }
  final header = lines[i];
  if (!header.contains('|')) {
    return false;
  }
  final headerCells = _splitTableRow(header);
  if (headerCells.isEmpty) {
    return false;
  }
  final alignments = _parseDelimiterRow(lines[i + 1]);
  return alignments != null && alignments.length == headerCells.length;
}

/// Splits a pipe-table row into trimmed cell strings.
///
/// One optional leading and trailing pipe is dropped, `\|` is left intact for
/// the inline parser to unescape, and `\\` is treated as an escaped backslash.
List<String> _splitTableRow(String line) {
  final trimmed = line.trim();
  final cells = <String>[];
  final current = StringBuffer();
  var i = 0;
  while (i < trimmed.length) {
    final char = trimmed[i];
    if (char == r'\' && i + 1 < trimmed.length) {
      // Keep the escape sequence verbatim; inline parsing resolves it later.
      current
        ..write(char)
        ..write(trimmed[i + 1]);
      i += 2;
      continue;
    }
    if (char == '|') {
      cells.add(current.toString().trim());
      current.clear();
      i++;
      continue;
    }
    current.write(char);
    i++;
  }
  cells.add(current.toString().trim());
  // Drop the empty cells produced by an optional leading/trailing pipe.
  if (cells.length > 1 && trimmed.startsWith('|')) {
    cells.removeAt(0);
  }
  if (cells.length > 1 && trimmed.endsWith('|') && !trimmed.endsWith(r'\|')) {
    cells.removeLast();
  }
  return cells;
}

/// Parses a delimiter row into per-column alignments, or null when [line] is
/// not a valid delimiter row (every cell must be `:?-+:?`).
List<MarkdownTableAlignment>? _parseDelimiterRow(String line) {
  if (!line.contains('-')) {
    return null;
  }
  final cells = _splitTableRow(line);
  if (cells.isEmpty) {
    return null;
  }
  final alignments = <MarkdownTableAlignment>[];
  for (final cell in cells) {
    if (!_tableDelimiterCellPattern.hasMatch(cell)) {
      return null;
    }
    final left = cell.startsWith(':');
    final right = cell.endsWith(':');
    alignments.add(
      left && right
          ? MarkdownTableAlignment.center
          : right
          ? MarkdownTableAlignment.right
          : left
          ? MarkdownTableAlignment.left
          : MarkdownTableAlignment.none,
    );
  }
  return alignments;
}

/// Whether [href] is an http/https URL the transcript may open on tap.
///
/// Only these schemes use the external URL launcher. Workspace references
/// have a separate session-scoped resolver; other URI schemes stay inert.
bool isTranscriptHttpUrl(String? href) {
  if (href == null) {
    return false;
  }
  final trimmed = href.trim();
  if (trimmed.isEmpty) {
    return false;
  }
  final uri = Uri.tryParse(trimmed);
  if (uri == null || !uri.hasScheme) {
    return false;
  }
  final scheme = uri.scheme.toLowerCase();
  return scheme == 'http' || scheme == 'https';
}

/// Parses inline markers in [source] into flat styled runs.
///
/// Unbalanced markers are emitted as literal text. Adjacent runs sharing the
/// same style are merged so callers get the fewest spans possible.
List<MarkdownInline> parseTranscriptMarkdownInline(String? source) {
  final text = source ?? '';
  if (text.isEmpty) {
    return const [];
  }
  // Guard against O(n^2) rescans on a pathological single line (many unclosed
  // `[`, `*`, or backtick markers each rescan to end of string). Above this
  // length inline styling is skipped and the text emitted literally. Fenced
  // code is a block, handled before this, so real code is never affected.
  if (text.length > _maxInlineScanLength) {
    return [MarkdownInline(text)];
  }
  final runs = <MarkdownInline>[];
  _parseInlineInto(runs, text, const _InlineStyle());
  return _mergeRuns(runs);
}

class _InlineStyle {
  const _InlineStyle({
    this.bold = false,
    this.italic = false,
    this.strikethrough = false,
    this.href,
  });

  final bool bold;
  final bool italic;
  final bool strikethrough;
  final String? href;

  _InlineStyle copyWith({
    bool? bold,
    bool? italic,
    bool? strikethrough,
    String? href,
  }) {
    return _InlineStyle(
      bold: bold ?? this.bold,
      italic: italic ?? this.italic,
      strikethrough: strikethrough ?? this.strikethrough,
      href: href ?? this.href,
    );
  }
}

const int _maxInlineDepth = 8;

/// Inline styling is skipped above this length to bound worst-case scanning.
const int _maxInlineScanLength = 20000;

/// Paragraphs longer than this arrive as one unstyled run.
const int transcriptMarkdownInlineScanLimit = _maxInlineScanLength;

void _parseInlineInto(
  List<MarkdownInline> out,
  String source,
  _InlineStyle style, {
  int depth = 0,
}) {
  // Depth guard: pathological nesting degrades to literal text instead of
  // exhausting the stack.
  if (depth > _maxInlineDepth) {
    _emit(out, source, style);
    return;
  }

  final buffer = StringBuffer();
  var i = 0;

  void flush() {
    if (buffer.isNotEmpty) {
      _emit(out, buffer.toString(), style);
      buffer.clear();
    }
  }

  while (i < source.length) {
    final char = source[i];

    // Backslash escape. CommonMark only escapes ASCII punctuation; before any
    // other character the backslash is literal. Consuming it unconditionally
    // silently mangled `C:\Data\config` into `C:Dataconfig` and `\d+` into
    // `d+`, breaking byte-for-byte preservation of ordinary prose.
    if (char == r'\' &&
        i + 1 < source.length &&
        _isAsciiPunctuation(source[i + 1])) {
      buffer.write(source[i + 1]);
      i += 2;
      continue;
    }

    if (char == r'$' && style.href == null) {
      final formula =
          (_displayFormula.matchAsPrefix(source, i) ??
                  _inlineFormula.matchAsPrefix(source, i))
              ?.group(0);
      if (formula != null && formula.length <= markdownFormulaLimit) {
        flush();
        out.add(
          MarkdownInline(
            formula,
            math: true,
            bold: style.bold,
            italic: style.italic,
            strikethrough: style.strikethrough,
          ),
        );
        i += formula.length;
        continue;
      }
      // Both dollars of an opening pair are text, not a formula from the
      // second one on.
      final dollars = _runLength(source, i, r'$');
      buffer.write(source.substring(i, i + dollars));
      i += dollars;
      continue;
    }

    // Inline code binds tightest and never nests other markers.
    if (char == '`') {
      final ticks = _runLength(source, i, '`');
      final closer = source.indexOf('`' * ticks, i + ticks);
      if (closer != -1) {
        flush();
        out.add(
          MarkdownInline(
            source.substring(i + ticks, closer),
            code: true,
            bold: style.bold,
            italic: style.italic,
            strikethrough: style.strikethrough,
            href: style.href,
          ),
        );
        i = closer + ticks;
        continue;
      }
      buffer.write(char);
      i++;
      continue;
    }

    // Link: [text](href), or an image ![alt](src) — which a transcript
    // renders as a link to its source, labelled by its alt text, rather than
    // leaving a stray `!` in front of a generic link.
    final image = char == '!' && source.startsWith('[', i + 1);
    if (char == '[' || image) {
      final link = _matchLink(source, image ? i + 1 : i);
      if (link != null) {
        flush();
        final label = image && link.text.trim().isEmpty
            ? _destinationName(link.href)
            : link.text;
        final labelRuns = <MarkdownInline>[];
        _parseInlineInto(
          labelRuns,
          label,
          style.copyWith(href: link.href),
          depth: depth + 1,
        );
        out.addAll(labelRuns);
        final visibleLabel = labelRuns.map((run) => run.text).join();
        if (!isTranscriptHttpUrl(link.href) && visibleLabel != link.href) {
          _emit(
            out,
            ' (${link.href})',
            style.copyWith(href: link.href),
            isTarget: true,
          );
        }
        i = link.end;
        continue;
      }
      buffer.write(char);
      i++;
      continue;
    }

    // Strikethrough: ~~text~~
    if (char == '~' && source.startsWith('~~', i)) {
      final closer = source.indexOf('~~', i + 2);
      if (closer != -1 && closer > i + 2) {
        flush();
        _parseInlineInto(
          out,
          source.substring(i + 2, closer),
          style.copyWith(strikethrough: true),
          depth: depth + 1,
        );
        i = closer + 2;
        continue;
      }
      buffer.write(char);
      i++;
      continue;
    }

    // The asterisks of src/*.ts, lib/**/*.ts and 2*3*4 mean themselves.
    if (char == '*' && i > 0) {
      final run = _runLength(source, i, '*');
      if (source[i - 1] == '/' ||
          run == 1 && _asciiWord.hasMatch(source[i - 1])) {
        buffer.write('*' * run);
        i += run;
        continue;
      }
    }

    // Strong: ** or __ (checked before single-marker emphasis).
    if ((char == '*' || char == '_') && source.startsWith(char * 2, i)) {
      final marker = char * 2;
      final closer = _findEmphasisCloser(source, i + 2, marker, char);
      if (closer != -1) {
        flush();
        _parseInlineInto(
          out,
          source.substring(i + 2, closer),
          style.copyWith(bold: true),
          depth: depth + 1,
        );
        i = closer + 2;
        continue;
      }
      buffer.write(char);
      i++;
      continue;
    }

    // Emphasis: * or _
    if (char == '*' || char == '_') {
      // `_` inside a word (snake_case) is literal, matching common renderers.
      final precededByWord = i > 0 && _isWordChar(source[i - 1]);
      final opensRun =
          i + 1 < source.length &&
          !_isSpace(source[i + 1]) &&
          source[i + 1] != char;
      if (opensRun && !(char == '_' && precededByWord)) {
        final closer = _findEmphasisCloser(source, i + 1, char, char);
        if (closer != -1 &&
            !(char == '_' &&
                closer + 1 < source.length &&
                _isWordChar(source[closer + 1]))) {
          flush();
          _parseInlineInto(
            out,
            source.substring(i + 1, closer),
            style.copyWith(italic: true),
            depth: depth + 1,
          );
          i = closer + 1;
          continue;
        }
      }
      buffer.write(char);
      i++;
      continue;
    }

    buffer.write(char);
    i++;
  }

  flush();
}

/// Finds the closing [marker] starting at [from], skipping inline code spans
/// and escaped characters. Returns -1 when unbalanced.
int _findEmphasisCloser(String source, int from, String marker, String char) {
  var i = from;
  while (i < source.length) {
    final current = source[i];
    if (current == r'\') {
      i += 2;
      continue;
    }
    if (current == '`') {
      final ticks = _runLength(source, i, '`');
      final closer = source.indexOf('`' * ticks, i + ticks);
      if (closer == -1) {
        return -1;
      }
      i = closer + ticks;
      continue;
    }
    if (source.startsWith(marker, i)) {
      // A single-char marker must not match the first half of a double marker.
      if (marker.length == 1 && source.startsWith(char * 2, i)) {
        i += 2;
        continue;
      }
      // Empty spans (`**` immediately closing) are not emphasis.
      if (i == from) {
        return -1;
      }
      // A closer may not be preceded by whitespace.
      if (_isSpace(source[i - 1])) {
        i += marker.length;
        continue;
      }
      return i;
    }
    i++;
  }
  return -1;
}

class _LinkMatch {
  const _LinkMatch(this.text, this.href, this.end);

  final String text;
  final String href;
  final int end;
}

/// Matches `[text](href)` at [start], allowing balanced brackets in the label.
///
/// The destination takes either CommonMark form. `<…>` is literal up to the
/// first unescaped `>` and may hold spaces and parentheses — the form agents
/// use for absolute paths. A bare destination keeps this parser's lenient
/// balanced-parenthesis scan, so `[a](my notes.md)` stays a link. Either may
/// be followed by a quoted title, which is never part of the path; a
/// parenthesised title is recognised only after an angle destination, where
/// it cannot be confused with a filename such as `notes (draft).md`.
_LinkMatch? _matchLink(String source, int start) {
  var depth = 0;
  var i = start;
  var labelEnd = -1;
  while (i < source.length) {
    final char = source[i];
    if (char == r'\') {
      i += 2;
      continue;
    }
    if (char == '[') {
      depth++;
    } else if (char == ']') {
      depth--;
      if (depth == 0) {
        labelEnd = i;
        break;
      }
    }
    i++;
  }
  if (labelEnd == -1 ||
      labelEnd + 1 >= source.length ||
      source[labelEnd + 1] != '(') {
    return null;
  }
  final label = source.substring(start + 1, labelEnd);

  final open = _skipLinkSpaces(source, labelEnd + 2);
  if (open < source.length && source[open] == '<') {
    final close = _angleDestinationEnd(source, open + 1);
    if (close == -1) return null;
    final href = _unescapeDestination(source.substring(open + 1, close));
    var j = _skipLinkSpaces(source, close + 1);
    if (j < source.length && const {'"', "'", '('}.contains(source[j])) {
      final titleEnd = _linkTitleEnd(source, j);
      if (titleEnd == -1) return null;
      j = _skipLinkSpaces(source, titleEnd + 1);
    }
    if (j >= source.length || source[j] != ')' || href.trim().isEmpty) {
      return null;
    }
    return _LinkMatch(label, href, j + 1);
  }

  var parens = 0;
  var j = labelEnd + 1;
  var hrefEnd = -1;
  while (j < source.length) {
    final char = source[j];
    if (char == '(') {
      parens++;
    } else if (char == ')') {
      parens--;
      if (parens == 0) {
        hrefEnd = j;
        break;
      }
    } else if (char == '\n') {
      return null;
    }
    j++;
  }
  if (hrefEnd == -1) {
    return null;
  }

  var href = source.substring(labelEnd + 2, hrefEnd);
  final title = _trailingLinkTitle.firstMatch(href);
  if (title != null) href = href.substring(0, title.start);
  if (href.trim().isEmpty) {
    return null;
  }
  return _LinkMatch(label, href.trim(), hrefEnd + 1);
}

final RegExp _asciiWord = RegExp('[A-Za-z0-9]');

/// A quoted title ending a bare destination: `(path "Title")`.
final RegExp _trailingLinkTitle = RegExp(
  r"""[ \t]+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')[ \t]*$""",
);

int _skipLinkSpaces(String source, int from) {
  var i = from;
  while (i < source.length && (source[i] == ' ' || source[i] == '\t')) {
    i++;
  }
  return i;
}

/// Index of the `>` closing an angle destination that opened before [from],
/// or -1. CommonMark forbids a newline or an unescaped `<` inside one.
int _angleDestinationEnd(String source, int from) {
  var i = from;
  while (i < source.length) {
    final char = source[i];
    if (char == r'\' && i + 1 < source.length) {
      i += 2;
      continue;
    }
    if (char == '>') return i;
    if (char == '<' || char == '\n') return -1;
    i++;
  }
  return -1;
}

/// Index of the delimiter closing the link title that opens at [open], or -1.
int _linkTitleEnd(String source, int open) {
  final closer = source[open] == '(' ? ')' : source[open];
  var i = open + 1;
  while (i < source.length) {
    final char = source[i];
    if (char == r'\' && i + 1 < source.length) {
      i += 2;
      continue;
    }
    if (char == closer) return i;
    if (char == '\n') return -1;
    i++;
  }
  return -1;
}

/// Applies CommonMark backslash escapes, which only escape ASCII punctuation.
/// A Windows path's `\U` in `C:\Users` is therefore left exactly as written.
String _unescapeDestination(String raw) {
  if (!raw.contains(r'\')) return raw;
  final out = StringBuffer();
  var i = 0;
  while (i < raw.length) {
    if (raw[i] == r'\' &&
        i + 1 < raw.length &&
        _isAsciiPunctuation(raw[i + 1])) {
      out.write(raw[i + 1]);
      i += 2;
      continue;
    }
    out.write(raw[i]);
    i++;
  }
  return out.toString();
}

/// The last path segment of a link destination, for an image with no alt.
String _destinationName(String href) {
  var name = href.trim();
  final cut = name.indexOf(RegExp('[?#]'));
  if (cut > 0) name = name.substring(0, cut);
  name = name.replaceAll(r'\', '/');
  while (name.length > 1 && name.endsWith('/')) {
    name = name.substring(0, name.length - 1);
  }
  final slash = name.lastIndexOf('/');
  final last = slash < 0 ? name : name.substring(slash + 1);
  return last.isEmpty ? href.trim() : last;
}

void _emit(
  List<MarkdownInline> out,
  String text,
  _InlineStyle style, {
  bool isTarget = false,
}) {
  if (text.isEmpty) {
    return;
  }
  out.add(
    MarkdownInline(
      text,
      bold: style.bold,
      italic: style.italic,
      strikethrough: style.strikethrough,
      href: style.href,
      isTarget: isTarget,
    ),
  );
}

List<MarkdownInline> _mergeRuns(List<MarkdownInline> runs) {
  if (runs.length < 2) {
    return runs;
  }
  final merged = <MarkdownInline>[];
  for (final run in runs) {
    final previous = merged.isEmpty ? null : merged.last;
    if (previous != null &&
        previous.bold == run.bold &&
        previous.italic == run.italic &&
        previous.code == run.code &&
        previous.strikethrough == run.strikethrough &&
        !previous.math &&
        !run.math &&
        previous.href == run.href &&
        !previous.isTarget &&
        !run.isTarget) {
      merged[merged.length - 1] = MarkdownInline(
        previous.text + run.text,
        bold: run.bold,
        italic: run.italic,
        code: run.code,
        strikethrough: run.strikethrough,
        href: run.href,
      );
      continue;
    }
    merged.add(run);
  }
  return merged;
}

int _runLength(String source, int start, String char) {
  var count = 0;
  var i = start;
  while (i < source.length && source[i] == char) {
    count++;
    i++;
  }
  return count;
}

bool _isSpace(String char) => char == ' ' || char == '\t' || char == '\n';

bool _isAsciiPunctuation(String char) {
  if (char.isEmpty) return false;
  final code = char.codeUnitAt(0);
  return (code >= 0x21 && code <= 0x2F) || // ! " # $ % & ' ( ) * + , - . /
      (code >= 0x3A && code <= 0x40) || // : ; < = > ? @
      (code >= 0x5B && code <= 0x60) || // [ \ ] ^ _ `
      (code >= 0x7B && code <= 0x7E); // { | } ~
}

bool _isWordChar(String char) {
  final code = char.codeUnitAt(0);
  return (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      char == '_';
}

/// Whether [source] contains any markdown the renderer would style.
///
/// Lets callers keep a cheap plain-text path for the common case.
bool transcriptMarkdownLooksPlain(String? source) {
  final text = source ?? '';
  if (text.isEmpty) {
    return true;
  }
  final blocks = parseTranscriptMarkdown(text);
  if (blocks.length != 1) {
    return false;
  }
  final only = blocks.first;
  if (only is! MarkdownParagraph) {
    return false;
  }
  if (only.spans.length != 1) {
    return false;
  }
  final span = only.spans.first;
  return !span.bold &&
      !span.italic &&
      !span.code &&
      !span.strikethrough &&
      !span.math &&
      span.href == null &&
      span.text == text.trim();
}
