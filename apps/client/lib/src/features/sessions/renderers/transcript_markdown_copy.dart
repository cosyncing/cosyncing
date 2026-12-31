/// Turns the selected part of a drawn Markdown block back into Markdown.
///
/// A block, list item or table selected whole comes back as it was written. A
/// partly selected one is written again from its runs, so its marks stay in
/// pairs and its links keep their address.
///
/// Governing doc: `docs/architecture/client-ui.md`.
library;

import 'dart:math' as math;

import 'package:cosyncing_client/src/features/sessions/renderers/transcript_markdown.dart';

/// Selected Markdown: `alone` when nothing outside its block is selected,
/// `joined` when it is copied with the blocks around it.
///
/// They differ where the marks would be in the way of a small copy: a command
/// out of a code span, or the words of one heading or list item.
typedef MarkdownCopy = ({String alone, String joined});

/// Whether a link to the given address opens here. A link that does draws its
/// label only; one that does not spells its address out after it.
typedef MarkdownLinkOpens = bool Function(String href);

/// The text [block] is drawn as, in reading order. Empty for a block without
/// inline text, such as a code block.
String drawnMarkdownText(
  MarkdownBlock block, {
  required MarkdownLinkOpens opens,
}) {
  final text = StringBuffer();
  for (final part in _partsOf(block, opens)) {
    text.write(part.marker);
    for (final run in part.runs) {
      text.write(run.text);
    }
  }
  return text.toString();
}

/// The Markdown for [drawnMarkdownText] of [block] from [start] to [end].
///
/// [source] is the text the block was parsed from, normalized by
/// [normalizeMarkdownNewlines]. Null when the block does not know its place in
/// it, or nothing is selected.
MarkdownCopy? copyMarkdownBlock(
  MarkdownBlock block, {
  required String source,
  required int start,
  required int end,
  required MarkdownLinkOpens opens,
}) {
  final range = block.source;
  if (range == null) return null;
  final parts = _partsOf(block, opens);
  final picked = <_Picked>[];
  var offset = 0;
  for (final (index, part) in parts.indexed) {
    final text = offset + part.marker.length;
    final next = text + part.length;
    if (end > offset && start < next) {
      picked.add((
        index: index,
        part: part,
        from: math.max(start - text, 0),
        to: math.max(math.min(end, next) - text, 0),
        marked: start < text,
      ));
    }
    offset = next;
  }
  if (picked.isEmpty) return null;

  if (block is MarkdownTable) {
    final joined = start <= 0 && end >= offset
        ? source.substring(range.start, range.end)
        : _tableRows(block, picked);
    return (
      alone: picked.length == 1
          ? _copyRuns(
              picked.single.part.runs,
              picked.single.from,
              picked.single.to,
              alone: true,
            )
          : joined,
      joined: joined,
    );
  }

  final marks = _blockMarks(block);
  final joined = StringBuffer();
  for (final (i, piece) in picked.indexed) {
    final lines = piece.part.source;
    if (lines == null) return null;
    if (i > 0) {
      joined.write(
        source.substring(picked[i - 1].part.source!.end, lines.start),
      );
    }
    joined.write(
      _copyPart(
        block,
        piece,
        source.substring(lines.start, lines.end),
        marks,
        alone: false,
      ),
    );
  }
  var together = joined.toString();
  final first = picked.first;
  final lines = first.part.source!;
  if (block is MarkdownList && first.index > 0) {
    // Items deep in a list would read as code without the ones above them.
    final indent = _indent
        .firstMatch(source.substring(lines.start, lines.end))![0]!
        .length;
    if (indent > 0) {
      together = together.replaceAll(
        RegExp('^[ \\t]{1,$indent}', multiLine: true),
        '',
      );
    }
  }
  return (
    alone: picked.length == 1 && !first.marked
        ? _copyPart(
            block,
            first,
            source.substring(lines.start, lines.end),
            marks,
            alone: true,
          )
        : together,
    joined: together,
  );
}

/// The Markdown for [code], what is selected of [block]'s code, in [source]
/// (see [copyMarkdownBlock]). [whole] when that is all of it.
///
/// The fence is only there beside other blocks: code copied by itself is
/// meant to run.
MarkdownCopy? copyMarkdownCode(
  MarkdownCodeBlock block, {
  required String source,
  required String code,
  required bool whole,
}) {
  final range = block.source;
  if (range == null) return null;
  final written = source.substring(range.start, range.end);
  if (whole && block.closed) return (alone: code, joined: written);
  final opening = written.split('\n').first.trimLeft();
  final fence = _fence.firstMatch(opening)?[0] ?? '```';
  return (alone: code, joined: '$opening\n$code\n$fence');
}

final RegExp _fence = RegExp('^(?:`+|~+)');
final RegExp _indent = RegExp(r'^[ \t]*');
final RegExp _headingMarks = RegExp(r'^ {0,3}#{1,6}[ \t]+');
final RegExp _quoteMarks = RegExp(r'^ {0,3}>[ \t]?', multiLine: true);
final RegExp _itemMarks = RegExp(
  r'^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\](?:[ \t]+|$))?',
);

/// What opens a line of [block], or null where nothing does.
RegExp? _blockMarks(MarkdownBlock block) => switch (block) {
  MarkdownHeading() => _headingMarks,
  MarkdownBlockquote() => _quoteMarks,
  MarkdownList() => _itemMarks,
  _ => null,
};

/// A stretch of a block with text of its own: a paragraph, a list item, a
/// table cell.
class _Part {
  _Part(
    List<MarkdownInline> spans,
    MarkdownLinkOpens opens, {
    this.marker = '',
    this.source,
  }) : runs = [
         for (final (i, run) in spans.indexed)
           if (!(run.isTarget &&
               i > 0 &&
               spans[i - 1].href == run.href &&
               opens(run.href!)))
             run,
       ];

  /// Drawn before the text.
  final String marker;

  /// The runs that are drawn.
  final List<MarkdownInline> runs;

  final MarkdownSourceRange? source;

  /// Length of the drawn text without [marker].
  late final int length = runs.fold(0, (sum, run) => sum + run.text.length);
}

/// The selected text of one part, without its marker, and whether any of the
/// marker is selected.
typedef _Picked = ({int index, _Part part, int from, int to, bool marked});

List<_Part> _partsOf(MarkdownBlock block, MarkdownLinkOpens opens) =>
    switch (block) {
      MarkdownParagraph(:final spans) ||
      MarkdownHeading(:final spans) ||
      MarkdownBlockquote(:final spans) => [
        _Part(spans, opens, source: block.source),
      ],
      MarkdownList(:final items) => [
        for (final item in items)
          _Part(item.spans, opens, marker: item.marker, source: item.source),
      ],
      MarkdownTable(:final header, :final rows) => [
        for (final cell in header) _Part(cell, opens),
        for (final row in rows)
          for (final cell in row) _Part(cell, opens),
      ],
      MarkdownCodeBlock() ||
      MarkdownFormula() ||
      MarkdownThematicBreak() => const [],
    };

/// [picked] of [block], whose lines in the source are [written].
String _copyPart(
  MarkdownBlock block,
  _Picked picked,
  String written,
  RegExp? marks, {
  required bool alone,
}) {
  final (:part, :from, :to, index: _, marked: _) = picked;
  final onlyCode =
      part.runs.length == 1 &&
      part.runs.single.code &&
      part.runs.single.href == null;
  if (from == 0 && to == part.length && !(alone && onlyCode)) {
    return alone && marks != null ? written.replaceAll(marks, '') : written;
  }
  final text = _copyRuns(part.runs, from, to, alone: alone);
  if (alone || marks == null) return text;
  if (block is MarkdownBlockquote) {
    return text.split('\n').map((line) => '> $line'.trimRight()).join('\n');
  }
  return from > 0 ? text : '${marks.firstMatch(written)?[0] ?? ''}$text';
}

/// The rows [picked] touches, cells that are not selected left empty.
String _tableRows(MarkdownTable table, List<_Picked> picked) {
  final columns = table.columnCount;
  final cells = {
    for (final cell in picked)
      cell.index: _copyRuns(
        cell.part.runs,
        cell.from,
        cell.to,
        alone: false,
      ).replaceAll(_barePipe, r'\|'),
  };
  String line(Iterable<String> cells) => '| ${cells.join(' | ')} |';
  final firstRow = picked.first.index ~/ columns;
  final lastRow = picked.last.index ~/ columns;
  return [
    for (var row = firstRow; row <= lastRow; row++) ...[
      line([
        for (var column = 0; column < columns; column++)
          cells[row * columns + column] ?? '',
      ]),
      if (row == 0 && lastRow > 0)
        line([
          for (final alignment in table.alignments)
            switch (alignment) {
              MarkdownTableAlignment.none => '---',
              MarkdownTableAlignment.left => ':--',
              MarkdownTableAlignment.center => ':-:',
              MarkdownTableAlignment.right => '--:',
            },
        ]),
    ],
  ].join('\n');
}

final RegExp _barePipe = RegExp(r'(?<!\\)\|');

enum _Emphasis { bold, italic, strikethrough }

/// The part `text` of the run at `index`, and whether it reaches either end.
typedef _Cut = ({
  int index,
  MarkdownInline run,
  String text,
  bool starts,
  bool ends,
});

/// Text to write, and the emphasis it carries.
typedef _Token = ({Set<_Emphasis> emphasis, String text});

/// The Markdown for the drawn text of [runs] from [from] to [to].
///
/// With [alone], a selection inside one run or one link's label is only its
/// words: marks around part of a phrase would be new, not kept.
String _copyRuns(
  List<MarkdownInline> runs,
  int from,
  int to, {
  required bool alone,
}) {
  final cuts = <_Cut>[];
  var offset = 0;
  for (final (index, run) in runs.indexed) {
    var start = math.max(from - offset, 0);
    var end = math.min(to - offset, run.text.length);
    if (start < end) {
      // Half a formula is no formula.
      if (run.math) (start, end) = (0, run.text.length);
      cuts.add((
        index: index,
        run: run,
        text: run.text.substring(start, end),
        starts: start == 0,
        ends: end == run.text.length,
      ));
    }
    offset += run.text.length;
  }
  if (cuts.isEmpty) return '';

  if (alone && !cuts.any((cut) => cut.run.math)) {
    final href = cuts.first.run.href;
    final inside = href == null
        ? cuts.length == 1 &&
              (cuts.single.run.code || !cuts.single.starts || !cuts.single.ends)
        : cuts.every((cut) => cut.run.href == href) &&
              !_isWholeLabel(runs, cuts);
    if (inside) return cuts.map((cut) => cut.text).join();
  }

  final tokens = <_Token>[];
  for (var i = 0; i < cuts.length;) {
    final link = cuts[i].run.href;
    if (link == null) {
      tokens.add((
        emphasis: _emphasisOf(cuts[i].run),
        text: _written(cuts[i]),
      ));
      i++;
      continue;
    }
    final label = <_Cut>[];
    var target = '';
    for (; i < cuts.length && cuts[i].run.href == link; i++) {
      if (cuts[i].run.isTarget) {
        target = cuts[i].text;
      } else {
        label.add(cuts[i]);
      }
    }
    if (label.isEmpty) {
      tokens.add((emphasis: const {}, text: target));
      continue;
    }
    final shared = label
        .map((cut) => _emphasisOf(cut.run))
        .reduce((a, b) => a.intersection(b));
    final words = _write([
      for (final cut in label)
        (
          emphasis: _emphasisOf(cut.run).difference(shared),
          text: _written(cut),
        ),
    ]);
    tokens.add((emphasis: shared, text: '[$words](${_destination(link)})'));
  }
  return _write(tokens);
}

/// Whether [cuts], all from one link, are its whole label.
bool _isWholeLabel(List<MarkdownInline> runs, List<_Cut> cuts) {
  bool isLabel(int index) =>
      index >= 0 &&
      index < runs.length &&
      runs[index].href == cuts.first.run.href &&
      !runs[index].isTarget;
  final first = cuts.first;
  final last = cuts.lastWhere((cut) => isLabel(cut.index), orElse: () => first);
  return isLabel(first.index) &&
      first.starts &&
      !isLabel(first.index - 1) &&
      last.ends &&
      !isLabel(last.index + 1);
}

Set<_Emphasis> _emphasisOf(MarkdownInline run) => {
  if (run.bold) _Emphasis.bold,
  if (run.italic) _Emphasis.italic,
  if (run.strikethrough) _Emphasis.strikethrough,
};

final RegExp _backticks = RegExp('`+');

/// The text of [cut], in backticks that its own cannot close if it is code.
String _written(_Cut cut) {
  if (!cut.run.code) return cut.text;
  final longest = _backticks
      .allMatches(cut.text)
      .fold(0, (most, match) => math.max(most, match[0]!.length));
  final ticks = '`' * (longest + 1);
  final pad = cut.text.startsWith('`') || cut.text.endsWith('`') ? ' ' : '';
  return '$ticks$pad${cut.text}$pad$ticks';
}

final RegExp _needsAngles = RegExp(r'[\s()<>]');
final RegExp _escapedInAngles = RegExp(r'[<>]|\\(?=[!-/:-@\[-`{-~])');

/// [href] as a link destination, in angle brackets where it needs them.
String _destination(String href) => _needsAngles.hasMatch(href)
    ? '<${href.replaceAllMapped(_escapedInAngles, (match) => '\\${match[0]}')}>'
    : href;

/// Writes [tokens] one after another, opening and closing emphasis between
/// them. Space at the edge of an emphasized phrase goes outside its marks,
/// which do not work beside it.
String _write(List<_Token> tokens) {
  final out = StringBuffer();
  final open = <({_Emphasis emphasis, String mark})>[];
  var space = '';
  for (final (:emphasis, :text) in tokens) {
    final words = text.trim();
    if (words.isEmpty) {
      space += text;
      continue;
    }
    var kept = 0;
    while (kept < open.length && emphasis.contains(open[kept].emphasis)) {
      kept++;
    }
    while (open.length > kept) {
      out.write(open.removeLast().mark);
    }
    final lead = text.length - text.trimLeft().length;
    out
      ..write(space)
      ..write(text.substring(0, lead));
    for (final each in _Emphasis.values) {
      if (!emphasis.contains(each)) continue;
      if (open.any((mark) => mark.emphasis == each)) continue;
      final mark = switch (each) {
        _Emphasis.bold => '**',
        // Three asterisks in a row are read in more than one way.
        _Emphasis.italic =>
          open.any((mark) => mark.emphasis == _Emphasis.bold) ? '_' : '*',
        _Emphasis.strikethrough => '~~',
      };
      open.add((emphasis: each, mark: mark));
      out.write(mark);
    }
    out.write(words);
    space = text.substring(lead + words.length);
  }
  while (open.isNotEmpty) {
    out.write(open.removeLast().mark);
  }
  return (out..write(space)).toString();
}
