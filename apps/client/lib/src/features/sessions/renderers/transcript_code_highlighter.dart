/// Dependency-free syntax highlighting for fenced code and whole files.
///
/// A lexical highlighter on purpose: it reads one line at a time, never parses
/// or executes code, and never changes a source character. A line's reader
/// returns what the next line starts inside of (a comment, a string, a script
/// element), so one file can be read from any line whose state is known.
library;

import 'dart:math' as math;

import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/painting.dart';

part 'transcript_code_lexers.dart';

/// Maximum fenced-code input that receives token styling: 128K UTF-16 code
/// units (Dart [String.length]), not a byte-size limit.
///
/// Larger blocks stay a single literal run. The transcript already bounds its
/// retained decoded window; this second bound prevents one legal message from
/// turning syntax highlighting into an unbounded allocation multiplier.
const int maxHighlightedTranscriptCodeUnits = 128 * 1024;

/// Maximum styled runs in one fenced block.
///
/// Highly alternating input can otherwise create nearly one widget span per
/// character. A block over the bound first gives up its finer runs (names,
/// types and operators), then all of them. It is calibrated for a snippet, and
/// a few hundred lines of ordinary source reach it: a host showing whole files
/// uses [TranscriptCodeLineHighlighter], which has no such bound.
const int maxHighlightedTranscriptCodeTokens = 4096;

/// Semantic class for one highlighted run.
enum TranscriptCodeTokenKind {
  /// Unstyled source text, including whitespace and ordinary identifiers.
  plain,

  /// Language keyword, markup tag, or Markdown heading.
  keyword,

  /// A name with a role: a data key, an attribute, a function, a variable.
  name,

  /// A type, annotation, section header, or command-line option.
  type,

  /// Quoted string or character literal.
  string,

  /// Numeric literal.
  number,

  /// Line or block comment.
  comment,

  /// Built-in literal such as `true`, `false`, or `null`.
  literal,

  /// Punctuation/operator with syntactic meaning.
  operator,

  /// A line a diff adds.
  added,

  /// A line a diff removes.
  removed,
}

/// One exact source slice and its semantic syntax class.
@immutable
class TranscriptCodeToken {
  /// Creates a token. [text] is never normalized or rewritten.
  const TranscriptCodeToken(this.text, {required this.kind});

  /// Exact source characters represented by this token.
  final String text;

  /// Semantic syntax class used by the theme-aware renderer.
  final TranscriptCodeTokenKind kind;

  @override
  bool operator ==(Object other) =>
      other is TranscriptCodeToken && other.text == text && other.kind == kind;

  @override
  int get hashCode => Object.hash(text, kind);

  @override
  String toString() => '${kind.name}(${text.replaceAll('\n', r'\n')})';
}

/// How a run of [kind] looks on top of [base].
TextStyle transcriptCodeStyle(
  TextStyle base,
  TranscriptCodeTokenKind kind,
  AppTokens tokens,
) => base.copyWith(
  color: switch (kind) {
    TranscriptCodeTokenKind.plain => tokens.textPrimary,
    TranscriptCodeTokenKind.keyword => tokens.syntaxKeyword,
    TranscriptCodeTokenKind.name => tokens.syntaxName,
    TranscriptCodeTokenKind.type => tokens.syntaxType,
    TranscriptCodeTokenKind.string => tokens.syntaxString,
    TranscriptCodeTokenKind.number => tokens.syntaxNumber,
    TranscriptCodeTokenKind.comment => tokens.syntaxComment,
    TranscriptCodeTokenKind.literal => tokens.syntaxLiteral,
    TranscriptCodeTokenKind.operator => tokens.textSecondary,
    TranscriptCodeTokenKind.added => tokens.diffAddText,
    TranscriptCodeTokenKind.removed => tokens.diffRemoveText,
  },
  fontStyle: kind == TranscriptCodeTokenKind.comment
      ? FontStyle.italic
      : FontStyle.normal,
  fontWeight: kind == TranscriptCodeTokenKind.keyword
      ? FontWeight.w600
      : FontWeight.normal,
);

/// Why a highlight attempt fell back to one plain run.
enum TranscriptCodeDecline {
  /// The language label has no reader.
  noProfile,

  /// Input exceeded [maxHighlightedTranscriptCodeUnits].
  tooLarge,

  /// Styling exceeded [maxHighlightedTranscriptCodeTokens].
  tooManyTokens,
}

/// One highlight attempt: its runs, and why it declined when it did.
typedef TranscriptCodeHighlight = ({
  List<TranscriptCodeToken> tokens,
  TranscriptCodeDecline? declined,
});

/// Highlights a bounded fenced-code body without changing any source byte.
///
/// Unknown languages, empty language labels, oversized blocks, and adversarial
/// token counts return one plain run.
List<TranscriptCodeToken> highlightTranscriptCode(
  String source, {
  required String language,
}) => highlightTranscriptCodeDetailed(source, language: language).tokens;

/// Highlights [source], reporting whether the highlighter declined.
///
/// [highlightTranscriptCode] answers the same question by returning one plain
/// run, but a caller cannot tell that apart from a file that genuinely has no
/// keywords in it.
TranscriptCodeHighlight highlightTranscriptCodeDetailed(
  String source, {
  required String language,
}) => TranscriptCodeStreamHighlighter(language: language).highlight(source);

/// Highlights code that is still being written, one version after another.
///
/// Each version is read on from the last line of the one before it: a line
/// that has ended never changes, and what the next one starts inside of is
/// known. The runs are the ones a reading from the top gives. A version that
/// is not the previous one with more text at its end is read from the top.
final class TranscriptCodeStreamHighlighter {
  /// Prepares to highlight one block written in [language].
  TranscriptCodeStreamHighlighter({required this.language})
    : _lexer = _lexerFor(language);

  /// The block's language label.
  final String language;

  final _Lexer? _lexer;
  final _Runs _runs = _Runs();
  String _source = '';

  /// Where the last line of [_source] starts, and what it starts inside of.
  int _lineStart = 0;
  Object? _lineState;

  /// How much of the last version was read, in code units.
  int get readUnits => _readUnits;
  int _readUnits = 0;

  /// The runs of [source], and why it has none when it has none.
  TranscriptCodeHighlight highlight(String source) {
    TranscriptCodeHighlight plain(TranscriptCodeDecline reason) => (
      tokens: [
        TranscriptCodeToken(source, kind: TranscriptCodeTokenKind.plain),
      ],
      declined: reason,
    );

    _readUnits = 0;
    final lexer = _lexer;
    if (source.isEmpty) return (tokens: const [], declined: null);
    if (lexer == null) return plain(TranscriptCodeDecline.noProfile);
    if (source.length > maxHighlightedTranscriptCodeUnits) {
      return plain(TranscriptCodeDecline.tooLarge);
    }

    if (!source.startsWith(_source)) {
      _lineStart = 0;
      _lineState = null;
    }
    _source = source;
    _readUnits = source.length - _lineStart;
    _runs.cut(_lineStart);
    while (true) {
      final newline = source.indexOf('\n', _lineStart);
      final line = source.substring(_lineStart, newline < 0 ? null : newline);
      final next = lexer.read(
        _Cursor(line, runs: _runs, base: _lineStart),
        _lineState,
      );
      if (newline < 0) break;
      _lineStart = newline + 1;
      _lineState = next;
      // Inside a comment or string the line break belongs to it.
      if (next == null) {
        _runs.add(_lineStart, TranscriptCodeTokenKind.plain);
      } else {
        _runs.extend(_lineStart);
      }
    }
    var runs = _runs;
    if (runs.length > maxHighlightedTranscriptCodeTokens) runs = runs.coarse();
    if (runs.length > maxHighlightedTranscriptCodeTokens) {
      return plain(TranscriptCodeDecline.tooManyTokens);
    }
    return (tokens: runs.tokensOf(source), declined: null);
  }
}

/// Highlights a whole source file one line at a time.
///
/// What a line starts inside of is worked out only as far down as a line has
/// been asked for: opening a file at its top reads the lines on screen, and a
/// jump to line 12,000 reads the lines above it once, without keeping them.
class TranscriptCodeLineHighlighter {
  /// Prepares [lines] for per-line highlighting as [language].
  factory TranscriptCodeLineHighlighter(
    List<String> lines, {
    required String language,
  }) {
    final lexer = _lexerFor(language);
    return TranscriptCodeLineHighlighter._(
      lines,
      lexer,
      declined: lexer == null
          ? TranscriptCodeDecline.noProfile
          : lines.any((line) => line.length > maxHighlightedTranscriptCodeUnits)
          ? TranscriptCodeDecline.tooLarge
          : null,
    );
  }

  TranscriptCodeLineHighlighter._(
    this._lines,
    this._lexer, {
    required this.declined,
  });

  final List<String> _lines;
  final _Lexer? _lexer;

  /// What each line starts inside of, for the lines settled so far.
  final List<Object?> _states = [null];

  /// Why some line in this file will render unstyled, when one will.
  ///
  /// Null means every line is highlighted. A host shows its "highlighting is
  /// off, the text is complete" notice exactly when this is non-null and the
  /// reason is not [TranscriptCodeDecline.noProfile] — an unknown language was
  /// never offered highlighting, so there is nothing to explain.
  final TranscriptCodeDecline? declined;

  /// Whether this file has a reader at all.
  bool get hasProfile => _lexer != null;

  /// The styled runs for the line at [index], zero-based.
  List<TranscriptCodeToken> tokensFor(int index) {
    final line = _lines[index];
    if (line.isEmpty) return const [];
    final lexer = _lexer;
    if (lexer == null || line.length > maxHighlightedTranscriptCodeUnits) {
      return [TranscriptCodeToken(line, kind: TranscriptCodeTokenKind.plain)];
    }
    while (_states.length <= index) {
      final above = _states.length - 1;
      _states.add(lexer.read(_Cursor(_lines[above]), _states[above]));
    }
    final runs = _Runs();
    final next = lexer.read(_Cursor(line, runs: runs), _states[index]);
    if (_states.length == index + 1) _states.add(next);
    return runs.tokensOf(line);
  }
}

/// Runs as end offsets, so that no text is copied while reading.
final class _Runs {
  final List<int> _ends = [];
  final List<TranscriptCodeTokenKind> _kinds = [];

  int get length => _ends.length;

  void add(int end, TranscriptCodeTokenKind kind) {
    if (_kinds.isNotEmpty && _kinds.last == kind) {
      _ends.last = end;
    } else {
      _ends.add(end);
      _kinds.add(kind);
    }
  }

  /// Lets the last run go on to [end].
  void extend(int end) => add(
    end,
    _kinds.isEmpty ? TranscriptCodeTokenKind.plain : _kinds.last,
  );

  /// Takes back everything after [end].
  void cut(int end) {
    while (_ends.isNotEmpty &&
        (_ends.length == 1 ? 0 : _ends[_ends.length - 2]) >= end) {
      _ends.removeLast();
      _kinds.removeLast();
    }
    if (_ends.isNotEmpty && _ends.last > end) _ends.last = end;
  }

  /// These runs without the finer kinds.
  _Runs coarse() {
    final out = _Runs();
    for (var i = 0; i < _ends.length; i++) {
      out.add(_ends[i], switch (_kinds[i]) {
        TranscriptCodeTokenKind.name ||
        TranscriptCodeTokenKind.type ||
        TranscriptCodeTokenKind.operator => TranscriptCodeTokenKind.plain,
        final kind => kind,
      });
    }
    return out;
  }

  List<TranscriptCodeToken> tokensOf(String source) => List.unmodifiable([
    for (var i = 0; i < _ends.length; i++)
      TranscriptCodeToken(
        source.substring(i == 0 ? 0 : _ends[i - 1], _ends[i]),
        kind: _kinds[i],
      ),
  ]);
}

/// A reading position in one line.
final class _Cursor {
  _Cursor(this.text, {this.runs, this.base = 0}) : end = text.length;

  final String text;

  /// Where runs go; null when only the next line's state is wanted.
  final _Runs? runs;

  /// Offset of [text] in the source [runs] describes.
  final int base;

  /// Where reading stops: the line's end, or that of an embedded part.
  int end;
  int index = 0;

  bool get done => index >= end;

  int get unit => text.codeUnitAt(index);

  /// The code unit at [at], or 0 outside the line.
  int unitAt(int at) => at >= 0 && at < end ? text.codeUnitAt(at) : 0;

  bool at(String mark) =>
      index + mark.length <= end && text.startsWith(mark, index);

  /// Where [mark] next occurs from [from], or -1.
  int find(Pattern mark, [int? from]) {
    final found = text.indexOf(mark, from ?? index);
    return found < end ? found : -1;
  }

  /// Where a match of [pattern] starting here ends, or null.
  int? match(RegExp pattern) {
    final match = pattern.matchAsPrefix(text, index);
    return match == null || match.end == index
        ? null
        : math.min(match.end, end);
  }

  /// The first position from [from] that is not a space.
  int skipSpace(int from) {
    var at = from;
    while (at < end && _isSpace(text.codeUnitAt(at))) {
      at++;
    }
    return at;
  }

  /// Whether this is the line's start, or follows a space.
  bool get afterSpace => index == 0 || _isSpace(text.codeUnitAt(index - 1));

  void take(int to, TranscriptCodeTokenKind kind) {
    if (to <= index) return;
    runs?.add(base + to, kind);
    index = to;
  }

  void rest(TranscriptCodeTokenKind kind) => take(end, kind);
}

/// Reads lines of one language family.
abstract base class _Lexer {
  const _Lexer();

  /// Reads [c]'s line, which starts inside [state], and returns what the next
  /// one starts inside of. Null is ordinary source, as at the top of a file.
  Object? line(_Cursor c, Object? state);

  /// [line], with whatever it left over taken as plain text.
  Object? read(_Cursor c, Object? state) {
    final next = line(c, state);
    c.rest(TranscriptCodeTokenKind.plain);
    return next;
  }
}

/// A comment or string, which may go on past the line it opened on.
final class _Open {
  const _Open(this.close, this.kind, {this.escapes = false});

  final String close;
  final TranscriptCodeTokenKind kind;
  final bool escapes;

  /// Where it ends when read from [from], or -1 when the line ends first.
  int endFrom(_Cursor c, int from) {
    if (!escapes) {
      final at = c.find(close, math.min(from, c.end));
      return at < 0 || at + close.length > c.end ? -1 : at + close.length;
    }
    final first = close.codeUnitAt(0);
    var at = from;
    while (at < c.end) {
      final unit = c.text.codeUnitAt(at);
      if (unit == 0x5c) {
        at += 2;
      } else if (unit == first && c.text.startsWith(close, at)) {
        return at + close.length > c.end ? -1 : at + close.length;
      } else {
        at++;
      }
    }
    return -1;
  }

  /// Takes it to its end or the line's, and returns whether it closed.
  bool take(_Cursor c, int from) {
    final to = endFrom(c, from);
    c.take(to < 0 ? c.end : to, kind);
    return to >= 0;
  }
}

bool _isSpace(int unit) => unit == 0x20 || unit == 0x09 || unit == 0x0d;

bool _isDigit(int unit) => unit >= 0x30 && unit <= 0x39;

/// Letters, `_`, `$` and everything outside ASCII, so that prose in another
/// script stays whole.
bool _isWordStart(int unit) =>
    (unit >= 0x61 && unit <= 0x7a) ||
    (unit >= 0x41 && unit <= 0x5a) ||
    unit == 0x5f ||
    unit == 0x24 ||
    unit >= 0x80;

bool _isWordPart(int unit) => _isWordStart(unit) || _isDigit(unit);

/// ``! % & * + - / : < = > ? [ ] { | } ~``
bool _isOperator(int unit) => switch (unit) {
  0x21 || 0x25 || 0x26 || 0x2a || 0x2b || 0x2d || 0x2f || 0x3a => true,
  0x3c || 0x3d || 0x3e || 0x3f || 0x5b || 0x5d => true,
  0x7b || 0x7c || 0x7d || 0x7e => true,
  _ => false,
};

Set<String> _words(String words) =>
    words.isEmpty ? const {} : words.split(' ').toSet();
