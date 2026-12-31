import 'dart:math' as math;

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_renderers.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_source_body.dart';
import 'package:flutter/material.dart';

/// Registry id of the renderer for comma- and tab-separated values.
const String tableFileRendererId = 'table';

/// CSV and TSV as a table; the text as it is stays under Source.
FileRendererDescriptor tableFileRenderer() => FileRendererDescriptor(
  id: tableFileRendererId,
  source: const BuiltInRendererSource(),
  extensions: const {'csv', 'tsv'},
  mimeTypes: const {'text/csv', 'text/tab-separated-values'},
  modes: const {FileViewMode.source, FileViewMode.rendered},
  prepare: (request) => FileRenderPreparation(
    state: _LazyTable(
      switch (request.content) {
        TextFileContent(:final text) => text,
        BinaryFileContent() => '',
      },
      tab: request.path.toLowerCase().endsWith('.tsv'),
    ),
  ),
  build: (context, request) => request.mode == FileViewMode.source
      ? FileSourceBody(
          lines: request.lines,
          surface: request.surface,
          tokens: request.tokens,
          anchorLine: request.anchorLine,
        )
      : _TableBody(
          key: ObjectKey(request.prepared),
          table: (request.prepared! as _LazyTable).table,
          surface: request.surface,
          tokens: request.tokens,
          onCopy: request.onCopy,
        ),
);

/// Read when the table is first shown, not for a reader who wants the source.
final class _LazyTable {
  _LazyTable(this._text, {required this.tab});

  final String _text;
  final bool tab;
  late final SeparatedTable table = SeparatedTable.parse(_text, tab: tab);
}

/// Rows and columns read from separated text. The first row names them.
final class SeparatedTable {
  SeparatedTable._(this.header, this.rows, this.columns, this.numeric);

  /// Reads [text]. The separator is the one its first line has most of; with
  /// [tab], a tab wins a tie.
  factory SeparatedTable.parse(String text, {bool tab = false}) {
    final separator = _separatorOf(text, tab: tab);
    final rows = <List<String>>[];
    var row = <String>[];
    var start = 0;
    var quoted = false;
    for (var at = 0; at <= text.length; at++) {
      final unit = at < text.length ? text.codeUnitAt(at) : _newline;
      if (at < text.length) {
        if (unit == _quote && (quoted || at == start)) {
          if (quoted &&
              at + 1 < text.length &&
              text.codeUnitAt(at + 1) == _quote) {
            at++;
          } else {
            quoted = !quoted;
          }
          continue;
        }
        if (quoted) continue;
        if (unit != separator && unit != _newline && unit != _return) continue;
      } else if (start == at && row.isEmpty) {
        break;
      }
      row.add(_unquoted(text.substring(start, at)));
      if (unit == _return &&
          at + 1 < text.length &&
          text.codeUnitAt(at + 1) == _newline) {
        at++;
      }
      start = at + 1;
      if (unit != separator || at >= text.length) {
        rows.add(row);
        row = [];
      }
    }
    final columns = rows.fold(0, (most, row) => math.max(most, row.length));
    final body = rows.length < 2 ? <List<String>>[] : rows.sublist(1);
    return SeparatedTable._(rows.firstOrNull ?? const [], body, columns, [
      for (var column = 0; column < columns; column++)
        _isNumeric(body, column, comma: separator != _comma),
    ]);
  }

  static const _quote = 0x22;
  static const _newline = 0x0a;
  static const _return = 0x0d;
  static const _comma = 0x2c;

  /// The names of the columns.
  final List<String> header;

  /// The rows under [header], in the file's order.
  final List<List<String>> rows;

  /// Cells in the longest row.
  final int columns;

  /// Whether a column holds numbers only.
  final List<bool> numeric;

  /// The text of one cell; empty where a row is short.
  static String cell(List<String> row, int column) =>
      column < row.length ? row[column] : '';

  static int _separatorOf(String text, {required bool tab}) {
    final choices = tab ? '\t,;|' : ',;\t|';
    final counts = List.filled(choices.length, 0);
    var quoted = false;
    for (final unit in text.codeUnits) {
      if (unit == _quote) quoted = !quoted;
      if (quoted) continue;
      if (unit == _newline || unit == _return) break;
      final choice = choices.codeUnits.indexOf(unit);
      if (choice >= 0) counts[choice]++;
    }
    return choices.codeUnitAt(counts.indexOf(counts.reduce(math.max)));
  }

  static String _unquoted(String value) =>
      value.length > 1 && value.startsWith('"') && value.endsWith('"')
      ? value.substring(1, value.length - 1).replaceAll('""', '"')
      : value;

  static bool _isNumeric(
    List<List<String>> rows,
    int column, {
    required bool comma,
  }) {
    var any = false;
    for (final row in rows) {
      final value = cell(row, column);
      if (value.isEmpty) continue;
      if (numberOf(value, comma: comma) == null) return false;
      any = true;
    }
    return any;
  }

  static final _number = RegExp(r'^[+-]?(?:0|[1-9]\d*)(?:[.,]\d+)?$');

  /// [value] as a number, when it is a short plain one. With [comma], `1,5`
  /// is one and a half.
  static double? numberOf(String value, {bool comma = true}) =>
      value.length > 17 ||
          !_number.hasMatch(value) ||
          (!comma && value.contains(','))
      ? null
      : double.tryParse(value.replaceFirst(',', '.'));

  /// The places of [rows] ordered by [column]. Empty cells come last either
  /// way, and equal ones keep the file's order.
  List<int> sorted(int column, {required bool descending}) {
    final texts = [for (final row in rows) cell(row, column).toLowerCase()];
    final numbers = numeric[column]
        ? [for (final text in texts) numberOf(text)]
        : null;
    return List.generate(rows.length, (index) => index)..sort((a, b) {
      if (texts[a].isEmpty || texts[b].isEmpty) {
        final empty = (texts[a].isEmpty ? 1 : 0) - (texts[b].isEmpty ? 1 : 0);
        return empty != 0 ? empty : a - b;
      }
      final order = numbers == null
          ? texts[a].compareTo(texts[b])
          : numbers[a]!.compareTo(numbers[b]!);
      return order == 0 ? a - b : (descending ? -order : order);
    });
  }
}

class _TableBody extends StatefulWidget {
  const _TableBody({
    required this.table,
    required this.surface,
    required this.tokens,
    required this.onCopy,
    super.key,
  });

  final SeparatedTable table;
  final FileSourceSurface surface;
  final AppTokens tokens;
  final void Function(String text)? onCopy;

  @override
  State<_TableBody> createState() => _TableBodyState();
}

class _TableBodyState extends State<_TableBody> {
  ({int column, bool descending})? _sort;
  List<int>? _order;

  /// Where each column starts, for a text scale; the last entry is the end.
  List<double> _edges = const [];
  double? _edgesFor;

  /// The columns on screen. A wide table builds no others.
  (int, int) _shown = (0, 0);
  double _viewport = 0;

  SeparatedTable get _table => widget.table;

  @override
  void initState() {
    super.initState();
    widget.surface.horizontal.addListener(_showColumns);
  }

  @override
  void dispose() {
    widget.surface.horizontal.removeListener(_showColumns);
    super.dispose();
  }

  void _showColumns() {
    final shown = _columnsOnScreen();
    if (shown != _shown) setState(() => _shown = shown);
  }

  (int, int) _columnsOnScreen() {
    final controller = widget.surface.horizontal;
    final from = controller.hasClients ? controller.offset : 0.0;
    var first = 0;
    while (first < _table.columns - 1 && _edges[first + 1] < from) {
      first++;
    }
    var last = first;
    while (last < _table.columns && _edges[last] < from + _viewport) {
      last++;
    }
    return (first, last);
  }

  /// As wide as the text of the first rows, within limits.
  void _measure(double scale) {
    if (_edgesFor == scale) return;
    _edgesFor = scale;
    int cells(String text) => text.codeUnits.fold(
      0,
      (sum, unit) => sum + (unit > 0x2e80 ? 2 : 1),
    );
    final rows = [_table.header, ..._table.rows.take(200)];
    final edges = [_gutter * scale];
    for (var column = 0; column < _table.columns; column++) {
      final widest = rows.fold(
        0,
        (most, row) => math.max(most, cells(SeparatedTable.cell(row, column))),
      );
      edges.add(
        edges.last + (widest * 7.0 + 28).clamp(64.0, 320.0) * scale,
      );
    }
    _edges = edges;
  }

  static const double _gutter = 48;

  void _sortBy(int column) {
    final sort = _sort;
    setState(() {
      _sort = sort?.column != column
          ? (column: column, descending: false)
          : sort!.descending
          ? null
          : (column: column, descending: true);
      _order = switch (_sort) {
        (:final column, :final descending) => _table.sorted(
          column,
          descending: descending,
        ),
        null => null,
      };
    });
    if (widget.surface.vertical.hasClients) widget.surface.vertical.jumpTo(0);
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final tokens = widget.tokens;
    final theme = Theme.of(context);
    final style = theme.textTheme.bodySmall!.copyWith(
      color: tokens.textPrimary,
    );
    final scale = MediaQuery.textScalerOf(context).scale(12) / 12;
    _measure(scale);
    final extent = 32 * scale;
    final rule = BorderSide(color: tokens.separator);
    final size = [
      l10n.fileTableRows(_table.rows.length),
      l10n.fileTableColumns(_table.columns),
    ].join(' · ');
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Expanded(
          child: LayoutBuilder(
            builder: (context, constraints) {
              _viewport = constraints.maxWidth;
              final (first, last) = _shown = _columnsOnScreen();
              Widget line(Widget number, Widget Function(int column) cell) =>
                  Row(
                    children: [
                      SizedBox(width: _edges.first, child: number),
                      SizedBox(width: _edges[first] - _edges.first),
                      for (var column = first; column < last; column++)
                        SizedBox(
                          width: _edges[column + 1] - _edges[column],
                          child: cell(column),
                        ),
                    ],
                  );
              Widget text(String value, int column, {bool strong = false}) =>
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 8),
                    child: Text(
                      value.replaceAll(RegExp(r'\s*[\r\n]+\s*'), ' '),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      textAlign: _table.numeric[column]
                          ? TextAlign.right
                          : TextAlign.left,
                      style: strong
                          ? style.copyWith(fontWeight: FontWeight.w600)
                          : style,
                    ),
                  );
              return Scrollbar(
                controller: widget.surface.horizontal,
                child: SingleChildScrollView(
                  controller: widget.surface.horizontal,
                  scrollDirection: Axis.horizontal,
                  child: SizedBox(
                    width: math.max(_edges.last, constraints.maxWidth),
                    child: Column(
                      children: [
                        Container(
                          height: 36 * scale,
                          decoration: BoxDecoration(
                            color: tokens.surface,
                            border: Border(bottom: rule),
                          ),
                          child: line(const SizedBox(), (column) {
                            final sorted = _sort?.column == column;
                            final name = SeparatedTable.cell(
                              _table.header,
                              column,
                            );
                            return Semantics(
                              button: true,
                              child: InkWell(
                                key: Key('file-table-column-$column'),
                                onTap: () => _sortBy(column),
                                child: Row(
                                  children: [
                                    Expanded(
                                      child: text(name, column, strong: true),
                                    ),
                                    if (sorted)
                                      Padding(
                                        padding: const EdgeInsets.only(
                                          right: 4,
                                        ),
                                        child: Icon(
                                          _sort!.descending
                                              ? Icons.arrow_downward
                                              : Icons.arrow_upward,
                                          size: 12,
                                          color: tokens.accent,
                                        ),
                                      ),
                                  ],
                                ),
                              ),
                            );
                          }),
                        ),
                        Expanded(
                          child: ListView.builder(
                            key: const Key('file-table-rows'),
                            controller: widget.surface.vertical,
                            itemExtent: extent,
                            itemCount: _table.rows.length,
                            itemBuilder: (context, index) {
                              final place = _order?[index] ?? index;
                              final row = _table.rows[place];
                              return DecoratedBox(
                                decoration: BoxDecoration(
                                  border: Border(bottom: rule),
                                ),
                                child: line(
                                  Padding(
                                    padding: const EdgeInsets.only(right: 8),
                                    child: Text(
                                      (place + 1).toString(),
                                      textAlign: TextAlign.right,
                                      style: style.copyWith(
                                        color: tokens.textTertiary,
                                      ),
                                    ),
                                  ),
                                  (column) => InkWell(
                                    onTap: () => showFileValue(
                                      context,
                                      name: SeparatedTable.cell(
                                        _table.header,
                                        column,
                                      ),
                                      value: SeparatedTable.cell(row, column),
                                      onCopy: widget.onCopy,
                                    ),
                                    child: SizedBox(
                                      height: extent,
                                      child: Align(
                                        alignment: _table.numeric[column]
                                            ? Alignment.centerRight
                                            : Alignment.centerLeft,
                                        child: text(
                                          SeparatedTable.cell(row, column),
                                          column,
                                        ),
                                      ),
                                    ),
                                  ),
                                ),
                              );
                            },
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              );
            },
          ),
        ),
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
          child: Text(
            size,
            key: const Key('file-table-size'),
            style: theme.textTheme.labelSmall?.copyWith(
              color: tokens.textSecondary,
            ),
          ),
        ),
      ],
    );
  }
}

/// Shows one [value] of a file whole, to read, select and copy.
Future<void> showFileValue(
  BuildContext context, {
  required String name,
  required String value,
  required void Function(String text)? onCopy,
}) => showDialog<void>(
  context: context,
  builder: (context) {
    final l10n = AppLocalizations.of(context);
    return AlertDialog(
      key: const Key('file-value'),
      title: name.isEmpty ? null : Text(name),
      content: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 560),
        child: SingleChildScrollView(
          child: SelectableText(value.isEmpty ? '—' : value),
        ),
      ),
      actions: [
        if (onCopy != null)
          TextButton(
            onPressed: () {
              Navigator.of(context).pop();
              onCopy(value);
            },
            child: Text(l10n.fileValueCopy),
          ),
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: Text(l10n.close),
        ),
      ],
    );
  },
);
