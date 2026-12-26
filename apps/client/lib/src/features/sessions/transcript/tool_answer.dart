/// The shape a tool's reply is easiest to read in.
///
/// For tools without a dedicated view: MCP servers, plugins, and whatever comes
/// next. A list of records becomes a table, other structured data stays
/// structured, and text stays text. Everything is bounded, and a field that may
/// hold a secret is replaced before it is formatted.
///
/// Governing doc: `docs/architecture/client-ui.md`.
library;

import 'dart:convert';

import 'package:cosyncing_client/src/features/sessions/transcript/tool_presentation.dart';

/// A tool's reply, ready to lay out.
sealed class ToolAnswer {
  const ToolAnswer({required this.truncated});

  /// Whether part of the reply was left out.
  final bool truncated;
}

/// A list of records.
final class ToolAnswerTable extends ToolAnswer {
  /// Creates a table.
  const ToolAnswerTable({
    required this.columns,
    required this.rows,
    required this.total,
    required super.truncated,
  });

  /// Field names, as the reply spells them.
  final List<String> columns;

  /// Cells, one list per record, in [columns] order.
  final List<List<String>> rows;

  /// How many records the reply holds.
  final int total;
}

/// Structured data that is no list of records.
final class ToolAnswerJson extends ToolAnswer {
  /// Creates a JSON reply.
  const ToolAnswerJson({required this.source, required super.truncated});

  /// Indented JSON.
  final String source;
}

/// Plain or formatted text.
final class ToolAnswerText extends ToolAnswer {
  /// Creates a text reply.
  const ToolAnswerText({
    required this.text,
    required this.isMarkdown,
    required super.truncated,
    this.whole,
  });

  /// The text, without control sequences.
  final String text;

  /// The reply as received, when [text] is only the start of it.
  final String? whole;

  /// Whether the text is written in Markdown.
  final bool isMarkdown;
}

const int _maxParsedChars = 256 * 1024;
const int _maxTextLines = 60;
const int _maxTextChars = 6000;
const int _maxColumns = 4;
const int _maxRows = 20;
const int _maxCellChars = 120;
const int _maxDepth = 6;
const int _maxEntries = 40;
const int _maxNodes = 600;
const int _maxStringChars = 1000;

/// Decides how to show [payload], or null when there is nothing in it.
///
/// [hidden] stands for a value that is left out because it may be a secret.
ToolAnswer? buildToolAnswer(Object? payload, {required String hidden}) {
  final value = _unwrap(payload);
  if (value == null) return null;
  if (value is String) return _textAnswer(value);
  if (value is! Map && value is! Iterable) return _textAnswer('$value');

  final records = _records(value);
  if (records != null) {
    final table = _table(records, hidden);
    if (table != null) return table;
  }
  if (value is Map ? value.isEmpty : (value as Iterable).isEmpty) return null;
  final copy = _BoundedCopy(hidden);
  final bounded = copy.of(value, '', 0);
  return ToolAnswerJson(
    source: _json(bounded),
    truncated: copy.truncated,
  );
}

/// Takes off the envelope a reply travels in: MCP content parts, and JSON sent
/// as text.
Object? _unwrap(Object? payload) {
  var value = payload;
  if (value is Map) {
    if (value['structuredContent'] case final Map<Object?, Object?> inner
        when inner.isNotEmpty) {
      return inner;
    }
    if (value['content'] case final List<Object?> parts) {
      value = _partsText(parts) ?? value;
    } else if (value.length == 1 && value['message'] is String) {
      value = value['message'];
    }
  } else if (value is List) {
    value = _partsText(value) ?? value;
  }
  if (value is! String) return value;
  final text = value.trim();
  if (text.isEmpty) return null;
  if (text.length <= _maxParsedChars &&
      (text.startsWith('{') || text.startsWith('['))) {
    try {
      final decoded = jsonDecode(text);
      if (decoded is Map || decoded is List) return decoded;
    } on FormatException {
      // Text that only starts like JSON.
    }
  }
  return value;
}

/// The text of `[{type: text, text: …}, …]`, or null when [parts] is not that.
String? _partsText(List<Object?> parts) {
  if (parts.isEmpty) return null;
  final texts = <String>[];
  for (final part in parts) {
    if (part is! Map || part['type'] != 'text') return null;
    final text = part['text'];
    if (text is! String) return null;
    texts.add(text);
  }
  return texts.join('\n\n');
}

/// The records in [value]: the value itself, or the only list in a wrapper such
/// as `{issues: […], total: 2}`.
List<Map<Object?, Object?>>? _records(Object value) {
  List<Map<Object?, Object?>>? asRecords(Object? list) {
    if (list is! List || list.isEmpty) return null;
    final records = list.whereType<Map<Object?, Object?>>().toList();
    return records.length == list.length ? records : null;
  }

  if (value is! Map) return asRecords(value);
  Object? only;
  for (final entry in value.values) {
    if (entry is Map) return null;
    if (entry is! List) continue;
    if (only != null) return null;
    only = entry;
  }
  return asRecords(only);
}

ToolAnswerTable? _table(List<Map<Object?, Object?>> records, String hidden) {
  final shown = records.take(_maxRows).toList();
  final columns = <String>[];
  var fieldsLeftOut = false;
  for (final record in shown) {
    for (final MapEntry(:key, :value) in record.entries) {
      final name = '$key';
      if (value == null || columns.contains(name)) continue;
      if (value is Map || value is Iterable || columns.length >= _maxColumns) {
        fieldsLeftOut = true;
      } else {
        columns.add(name);
      }
    }
  }
  // One field is a list, and a list reads better as it is.
  if (columns.length < 2) return null;
  return ToolAnswerTable(
    columns: List.unmodifiable(columns),
    rows: [
      for (final record in shown)
        [
          for (final column in columns)
            isRedactedToolField(column)
                ? hidden
                : _cell(_field(record, column)),
        ],
    ],
    total: records.length,
    truncated: fieldsLeftOut || shown.length < records.length,
  );
}

Object? _field(Map<Object?, Object?> record, String name) {
  if (record.containsKey(name)) return record[name];
  for (final MapEntry(:key, :value) in record.entries) {
    if ('$key' == name) return value;
  }
  return null;
}

String _cell(Object? value) {
  if (value == null || value is Map || value is Iterable) return '';
  final text = sanitizeControlSequences(
    _clip('$value', _maxCellChars * 2),
  ).replaceAll(RegExp(r'\s+'), ' ').trim();
  return _clip(text, _maxCellChars);
}

ToolAnswer? _textAnswer(String value) {
  final fallback = buildToolFallbackPresentation(value);
  if (looksBinaryToolText(value)) {
    return ToolAnswerText(
      text: fallback.rows.firstOrNull?.value ?? '',
      isMarkdown: false,
      truncated: true,
    );
  }
  final body = boundToolBody(
    value,
    keepTail: false,
    maxLines: _maxTextLines,
    maxChars: _maxTextChars,
  );
  if (body.isEmpty) return null;
  return ToolAnswerText(
    text: body.text,
    isMarkdown: _markdown.hasMatch(body.text),
    truncated: body.truncated,
    whole: body.truncated ? value : null,
  );
}

/// Marks only Markdown uses: a heading, a fence, a table rule, a link, bold.
/// Dashes and numbers alone also start lines of ordinary output.
final RegExp _markdown = RegExp(
  r'^#{1,6} \S|^```|^\|[ :|-]+\|\s*$|\]\(https?://|\*\*[^*\n]+\*\*',
  multiLine: true,
);

const String _more = '…';

String _clip(String value, int limit) =>
    value.length <= limit ? value : '${value.substring(0, limit)}$_more';

String _json(Object? value) =>
    const JsonEncoder.withIndent('  ').convert(value);

/// Copies a payload within fixed bounds, without the values of secret fields.
final class _BoundedCopy {
  _BoundedCopy(this._hidden);

  final String _hidden;
  bool truncated = false;
  int _nodes = 0;
  final List<Object> _open = [];

  Object? of(Object? value, String name, int depth) {
    _nodes += 1;
    if (name.isNotEmpty && value != null && isRedactedToolField(name)) {
      return _hidden;
    }
    if (value is String) {
      if (value.length > _maxStringChars) truncated = true;
      return sanitizeControlSequences(_clip(value, _maxStringChars));
    }
    if (value is num) return value.isFinite ? value : '$value';
    if (value == null || value is bool) return value;
    if (value is! Map && value is! Iterable) return '$value';
    if (depth >= _maxDepth ||
        _nodes >= _maxNodes ||
        _open.any((open) => identical(open, value))) {
      truncated = true;
      return _more;
    }
    _open.add(value);
    final Object copy;
    if (value is Map) {
      if (value.length > _maxEntries) truncated = true;
      copy = <String, Object?>{
        for (final MapEntry(:key, value: item) in value.entries.take(
          _maxEntries,
        ))
          if (_room()) '$key': of(item, '$key', depth + 1),
      };
    } else {
      final list = value as Iterable<Object?>;
      if (list.length > _maxEntries) truncated = true;
      copy = <Object?>[
        for (final item in list.take(_maxEntries))
          if (_room()) of(item, '', depth + 1),
      ];
    }
    _open.removeLast();
    return copy;
  }

  bool _room() {
    if (_nodes < _maxNodes) return true;
    truncated = true;
    return false;
  }
}
