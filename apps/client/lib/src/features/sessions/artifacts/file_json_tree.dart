import 'dart:convert';
import 'dart:math' as math;

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_fonts.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_renderers.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_table_renderer.dart';
import 'package:cosyncing_client/src/features/sessions/renderers/transcript_code_highlighter.dart';
import 'package:flutter/material.dart';

/// One value of a JSON document, by its place in the text.
///
/// Keeping the place instead of the decoded value shows and copies numbers
/// and escapes as they were written.
final class JsonEntry {
  JsonEntry._(this.parent, this.depth, this.name, this.start, this.end);

  /// Index of the object or list around it; -1 for the outermost value.
  final int parent;

  /// Levels above it.
  final int depth;

  /// Its key, or its number in a list or among records.
  final String name;

  /// Where its text starts.
  final int start;

  /// Where its text ends.
  int end;

  /// Values directly inside it.
  int count = 0;

  /// Index of the first entry after everything inside it.
  late int next;
}

/// The values of [text] from the outside in, or null when it is not valid.
///
/// With [records], [text] holds one value per line.
List<JsonEntry>? readJsonEntries(String text, {bool records = false}) {
  final entries = <JsonEntry>[];
  final token = RegExp(
    r'"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"'
    r'|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[\[{}\]]',
  );
  var parent = -1;
  var at = 0;
  var values = 0;
  while (true) {
    final from = at;
    while (at < text.length && ' \t\r\n'.contains(text[at])) {
      at++;
    }
    final around = parent < 0 ? null : entries[parent];
    final object = around != null && text[around.start] == '{';
    if (around != null) {
      if (at < text.length && text[at] == (object ? '}' : ']')) {
        around
          ..end = ++at
          ..next = entries.length;
        parent = around.parent;
        continue;
      }
      if (around.count > 0) {
        if (at >= text.length || text[at] != ',') return null;
        at++;
        while (at < text.length && ' \t\r\n'.contains(text[at])) {
          at++;
        }
      }
    } else if (at == text.length && (records || values > 0)) {
      break;
    } else if (values > 0 &&
        (!records || !text.substring(from, at).contains('\n'))) {
      return null;
    }
    var name = '${around == null ? values++ : around.count++}';
    if (object) {
      final key = token.matchAsPrefix(text, at)?.group(0);
      if (key == null || key[0] != '"') return null;
      name = jsonDecode(key) as String;
      at += key.length;
      while (at < text.length && ' \t\r\n'.contains(text[at])) {
        at++;
      }
      if (at >= text.length || text[at] != ':') return null;
      at++;
      while (at < text.length && ' \t\r\n'.contains(text[at])) {
        at++;
      }
    }
    final value = token.matchAsPrefix(text, at)?.group(0);
    if (value == null || value == '}' || value == ']') return null;
    final entry = JsonEntry._(
      parent,
      around == null ? 0 : around.depth + 1,
      name,
      at,
      at + value.length,
    )..next = entries.length + 1;
    entries.add(entry);
    at += value.length;
    if (value == '{' || value == '[') parent = entries.length - 1;
  }
  return entries;
}

/// A JSON document as a tree whose branches open and close.
class JsonTree extends StatefulWidget {
  /// Shows [entries], read from [text].
  const JsonTree({
    required this.text,
    required this.entries,
    required this.records,
    required this.surface,
    required this.tokens,
    required this.onCopy,
    super.key,
  });

  /// The document.
  final String text;

  /// What [readJsonEntries] found in it.
  final List<JsonEntry> entries;

  /// Whether the outermost values are one record each.
  final bool records;

  /// The host's scroll controllers.
  final FileSourceSurface surface;

  /// Resolved design tokens.
  final AppTokens tokens;

  /// Puts text on the clipboard.
  final void Function(String text)? onCopy;

  @override
  State<JsonTree> createState() => _JsonTreeState();
}

class _JsonTreeState extends State<JsonTree> {
  /// Levels that are open, but for the entries in [_toggled].
  late int _depth = widget.records ? 0 : 1;
  final _toggled = <int>{};
  late List<int> _rows = _visible();

  bool _isOpen(int index) =>
      (widget.entries[index].depth < _depth) != _toggled.contains(index);

  List<int> _visible() {
    final rows = <int>[];
    for (var index = 0; index < widget.entries.length;) {
      rows.add(index);
      index = _isOpen(index) ? index + 1 : widget.entries[index].next;
    }
    return rows;
  }

  void _toggle(int index) => setState(() {
    if (!_toggled.remove(index)) _toggled.add(index);
    _rows = _visible();
  });

  void _openTo(int depth) => setState(() {
    _depth = depth;
    _toggled.clear();
    _rows = _visible();
  });

  String _valueOf(JsonEntry entry) =>
      widget.text.substring(entry.start, entry.end);

  bool _isList(JsonEntry entry) => widget.text[entry.start] == '[';

  /// The way to an entry as code writes it: `$.items[2].name`.
  String _pathOf(int index) {
    final parts = <String>[];
    for (var at = index; at >= 0; at = widget.entries[at].parent) {
      final entry = widget.entries[at];
      if (entry.parent < 0) {
        if (widget.records) parts.add('[${entry.name}]');
      } else if (_isList(widget.entries[entry.parent])) {
        parts.add('[${entry.name}]');
      } else {
        parts.add(
          RegExp(r'^[A-Za-z_$][\w$]*$').hasMatch(entry.name)
              ? '.${entry.name}'
              : '[${jsonEncode(entry.name)}]',
        );
      }
    }
    return '\$${parts.reversed.join()}';
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final tokens = widget.tokens;
    final theme = Theme.of(context);
    final style = theme.textTheme.bodySmall!.copyWith(
      fontFamily: kMonoFontFamily,
      fontFamilyFallback: kMonoFontFallback,
      color: tokens.textPrimary,
    );
    final scale = MediaQuery.textScalerOf(context).scale(12) / 12;
    String size(JsonEntry entry) => _isList(entry)
        ? l10n.fileJsonItems(entry.count)
        : l10n.fileJsonFields(entry.count);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.only(left: 12, right: 4),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  widget.records
                      ? l10n.fileJsonItems(
                          widget.entries.where((e) => e.parent < 0).length,
                        )
                      : size(widget.entries.first),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: theme.textTheme.labelSmall?.copyWith(
                    color: tokens.textSecondary,
                  ),
                ),
              ),
              TextButton(
                key: const Key('file-json-expand'),
                onPressed: () => _openTo(1 << 20),
                child: Text(l10n.fileJsonExpandAll),
              ),
              TextButton(
                key: const Key('file-json-fold'),
                onPressed: () => _openTo(widget.records ? 0 : 1),
                child: Text(l10n.fileJsonFoldAll),
              ),
            ],
          ),
        ),
        Expanded(
          child: ListView.builder(
            key: const Key('file-json-tree'),
            controller: widget.surface.vertical,
            itemExtent: 32 * scale,
            itemCount: _rows.length,
            itemBuilder: (context, row) {
              final index = _rows[row];
              final entry = widget.entries[index];
              final value = _valueOf(entry);
              final branch = value[0] == '{' || value[0] == '[';
              final open = branch && _isOpen(index);
              final root = !widget.records && entry.parent < 0;
              return InkWell(
                onTap: branch
                    ? () => _toggle(index)
                    : () => showFileValue(
                        context,
                        name: _pathOf(index),
                        value: value,
                        onCopy: widget.onCopy,
                      ),
                child: Row(
                  children: [
                    // Deep levels stay readable on a phone.
                    SizedBox(width: 8 + math.min(entry.depth, 12) * 14),
                    SizedBox.square(
                      dimension: 16,
                      child: entry.count == 0
                          ? null
                          : Icon(
                              open ? Icons.expand_more : Icons.chevron_right,
                              size: 16,
                              color: tokens.textTertiary,
                            ),
                    ),
                    const SizedBox(width: 4),
                    Expanded(
                      child: Text.rich(
                        TextSpan(
                          children: [
                            TextSpan(
                              text: root ? r'$' : entry.name,
                              style: transcriptCodeStyle(
                                style,
                                TranscriptCodeTokenKind.name,
                                tokens,
                              ),
                            ),
                            const TextSpan(text: '  '),
                            if (branch)
                              TextSpan(
                                text: size(entry),
                                style: TextStyle(color: tokens.textTertiary),
                              )
                            else
                              TextSpan(
                                text: value.length > 400
                                    ? value.substring(0, 400)
                                    : value,
                                style: transcriptCodeStyle(
                                  style,
                                  value[0] == '"'
                                      ? TranscriptCodeTokenKind.string
                                      : 'tfn'.contains(value[0])
                                      ? TranscriptCodeTokenKind.literal
                                      : TranscriptCodeTokenKind.number,
                                  tokens,
                                ),
                              ),
                          ],
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: style,
                      ),
                    ),
                    if (widget.onCopy case final copy?)
                      ActionMenuButton(
                        key: Key('file-json-more-${_pathOf(index)}'),
                        tooltip: l10n.fileViewerMoreActions,
                        icon: StrokeIcon(
                          StrokeGlyph.more,
                          size: 16,
                          color: tokens.textTertiary,
                        ),
                        style: IconButton.styleFrom(padding: EdgeInsets.zero),
                        heading: MenuHeading(title: _pathOf(index)),
                        actions: () => [
                          MenuAction(
                            glyph: StrokeGlyph.copy,
                            label: l10n.fileValueCopy,
                            onSelected: () => copy(value),
                          ),
                          MenuAction(
                            glyph: StrokeGlyph.steps,
                            label: l10n.fileJsonCopyPath,
                            onSelected: () => copy(_pathOf(index)),
                          ),
                        ],
                      ),
                  ],
                ),
              );
            },
          ),
        ),
      ],
    );
  }
}
