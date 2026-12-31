import 'dart:math' as math;

import 'package:cosyncing_client/src/features/sessions/artifacts/file_json_tree.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_renderers.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_source_body.dart';
import 'package:cosyncing_client/src/features/sessions/renderers/transcript_code_highlighter.dart';
import 'package:flutter/widgets.dart';

/// Registry id of the renderers for JSON.
const String compactJsonFileRendererId = 'json';

/// Valid JSON as a tree; with [records], one value per line. The file as it
/// is stays under Source.
FileRendererDescriptor jsonTreeFileRenderer(
  String text,
  List<JsonEntry> entries, {
  required bool records,
}) => FileRendererDescriptor(
  id: compactJsonFileRendererId,
  source: const BuiltInRendererSource(),
  modes: const {FileViewMode.source, FileViewMode.rendered},
  prepare: (request) => FileRenderPreparation(
    state: TranscriptCodeLineHighlighter(request.lines, language: 'json'),
  ),
  build: (context, request) => request.mode == FileViewMode.rendered
      ? JsonTree(
          key: ObjectKey(entries),
          text: text,
          entries: entries,
          records: records,
          surface: request.surface,
          tokens: request.tokens,
          onCopy: request.onCopy,
        )
      : FileSourceBody(
          lines: request.lines,
          surface: request.surface,
          tokens: request.tokens,
          anchorLine: request.anchorLine,
          spanBuilder: codeSpanBuilder(
            request.prepared as TranscriptCodeLineHighlighter?,
            request.tokens,
          ),
        ),
);

/// The longest text that is read at a glance: a short document or list stays
/// on one line.
const int _oneLine = 80;

const int _deepest = 32;

/// JSON written on one line that is no whole document, such as the first part
/// of a large file, laid out one value per line; the file as it is stays under
/// Source.
///
/// Not in the registry: the host swaps it in for the code renderer when
/// [isCompactJson] says the file needs it, so an ordinary JSON file is not
/// offered a second face that looks the same.
FileRendererDescriptor compactJsonFileRenderer() => FileRendererDescriptor(
  id: compactJsonFileRendererId,
  source: const BuiltInRendererSource(),
  modes: const {FileViewMode.source, FileViewMode.rendered},
  wrapsRendered: true,
  prepare: (request) => FileRenderPreparation(state: _CompactJson(request)),
  build: (context, request) {
    final document = request.prepared! as _CompactJson;
    final face = request.mode == FileViewMode.rendered
        ? document.laidOut
        : document.asWritten;
    return FileSourceBody(
      lines: face.lines,
      surface: request.surface,
      tokens: request.tokens,
      anchorLine: request.anchorLine,
      spanBuilder: codeSpanBuilder(face.highlighter, request.tokens),
    );
  },
);

typedef _Face = ({
  List<String> lines,
  TranscriptCodeLineHighlighter highlighter,
});

/// One document's two faces, each prepared when it is first shown.
final class _CompactJson {
  _CompactJson(this._request);

  final FileRenderRequest _request;

  late final _Face laidOut = _face(
    layOutJson(_request.lines.join('\n')).split('\n'),
  );
  late final _Face asWritten = _face(_request.lines);

  static _Face _face(List<String> lines) => (
    lines: lines,
    highlighter: TranscriptCodeLineHighlighter(lines, language: 'json'),
  );
}

/// Whether [text] is an object or array on a single line too long to read.
bool isCompactJson(String text) {
  if (text.length <= _oneLine) return false;
  final start = text.indexOf(RegExp(r'\S'));
  if (start < 0 || !'{['.contains(text[start])) return false;
  final newline = text.indexOf('\n', start);
  return newline < 0 || text.indexOf(RegExp(r'\S'), newline) < 0;
}

/// [source] with one value per line, indented by two spaces.
///
/// Only whitespace between tokens changes, so numbers, escapes, repeated keys
/// and a truncated or invalid document are all shown exactly as written. A
/// short list of plain values stays on one line, and nesting past
/// [_deepest] is indented no further, so that the result stays in proportion.
String layOutJson(String source) {
  final out = StringBuffer();
  var depth = 0;
  void newLine() => out
    ..write('\n')
    ..write('  ' * math.min(depth, _deepest));

  var at = 0;
  while (at < source.length) {
    final unit = source.codeUnitAt(at);
    switch (unit) {
      case 0x20 || 0x09 || 0x0a || 0x0d:
        at++;
      case 0x22:
        final end = _stringEnd(source, at);
        out.write(source.substring(at, end));
        at = end;
      case 0x7b || 0x5b:
        final short = _shortEnd(source, at);
        if (short != null) {
          out.write(_onOneLine(source.substring(at, short)));
          at = short;
        } else {
          out.writeCharCode(unit);
          depth++;
          newLine();
          at++;
        }
      case 0x7d || 0x5d:
        if (depth > 0) depth--;
        newLine();
        out.writeCharCode(unit);
        at++;
      case 0x2c:
        out.writeCharCode(unit);
        newLine();
        at++;
      case 0x3a:
        out.write(': ');
        at++;
      default:
        out.writeCharCode(unit);
        at++;
    }
  }
  return out.toString();
}

/// Where the string opened at [start] ends, or the text when it never does.
int _stringEnd(String source, int start) {
  var at = start + 1;
  while (at < source.length) {
    final unit = source.codeUnitAt(at);
    if (unit == 0x5c) {
      at += 2;
    } else if (unit == 0x22) {
      return at + 1;
    } else {
      at++;
    }
  }
  return source.length;
}

/// Where the bracket at [start] closes when what it holds stays on one line:
/// nothing at all, or a short list of plain values.
int? _shortEnd(String source, int start) {
  final list = source.codeUnitAt(start) == 0x5b;
  var empty = true;
  var at = start + 1;
  while (at < source.length && at - start < _oneLine) {
    final unit = source.codeUnitAt(at);
    if (unit == 0x5d || unit == 0x7d) return at + 1;
    if (unit == 0x5b || unit == 0x7b) return null;
    if (unit > 0x20) empty = false;
    if (!list && !empty) return null;
    at = unit == 0x22 ? _stringEnd(source, at) : at + 1;
  }
  return null;
}

/// A bracket [_shortEnd] accepted, with one space after each comma.
String _onOneLine(String source) {
  final out = StringBuffer();
  var at = 0;
  while (at < source.length) {
    final unit = source.codeUnitAt(at);
    final end = unit == 0x22 ? _stringEnd(source, at) : at + 1;
    if (unit > 0x20) out.write(source.substring(at, end));
    if (unit == 0x2c) out.write(' ');
    at = end;
  }
  return out.toString();
}
