import 'dart:convert';
import 'dart:typed_data';

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_fonts.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_renderers.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_source_body.dart';
import 'package:cosyncing_client/src/features/sessions/renderers/message_renderer_registry.dart';
import 'package:cosyncing_client/src/features/sessions/renderers/transcript_code_highlighter.dart';
import 'package:flutter/material.dart';

/// Registry id of the renderer for Jupyter notebooks.
const String notebookFileRendererId = 'notebook';

/// One cell of a notebook, as text to show. Nothing in it runs.
typedef NotebookCell = ({
  /// Markdown, or the code inside a fence.
  String source,

  /// The number a run gave a code cell; null for a cell that did not run.
  int? run,
  bool isCode,
  List<Uint8List> pictures,
  List<NotebookOutput> outputs,
});

/// One output of a code cell. Exactly one of its parts is set.
typedef NotebookOutput = ({
  Uint8List? picture,
  String? markdown,
  String? text,
  bool failed,
});

/// The cells of [text], or null when it is no notebook.
List<NotebookCell>? readNotebook(String text) {
  final Object? book;
  try {
    book = jsonDecode(text);
  } on FormatException {
    return null;
  }
  if (book is! Map || book['cells'] is! List) return null;
  final metadata = _map(book['metadata']);
  final language =
      _map(metadata['language_info'])['name'] ??
      _map(metadata['kernelspec'])['language'];
  return [
    for (final cell
        in (book['cells'] as List).whereType<Map<String, dynamic>>())
      if (cell['cell_type'] == 'code')
        (
          source: _fenced(
            _joined(cell['source']),
            language is String ? language : 'python',
          ),
          run: cell['execution_count'] is int
              ? cell['execution_count'] as int
              : null,
          isCode: true,
          pictures: const [],
          outputs: [
            if (cell['outputs'] case final List<dynamic> outputs)
              for (final output in outputs.whereType<Map<String, dynamic>>())
                ?_output(output),
          ],
        )
      else
        (
          source: cell['cell_type'] == 'markdown'
              ? _joined(cell['source'])
              : _fenced(_joined(cell['source']), ''),
          run: null,
          isCode: false,
          pictures: [
            for (final attachment in _map(cell['attachments']).values)
              ?_picture(_map(attachment)),
          ],
          outputs: const [],
        ),
  ];
}

Map<String, dynamic> _map(Object? value) =>
    value is Map<String, dynamic> ? value : const {};

String _joined(Object? value, [String separator = '']) => switch (value) {
  final String text => text,
  final List<dynamic> lines => lines.whereType<String>().join(separator),
  _ => '',
};

/// [code] in a Markdown fence no line of it can close.
String _fenced(String code, String language) {
  var longest = 2;
  for (final run in RegExp('`{3,}').allMatches(code)) {
    if (run.end - run.start > longest) longest = run.end - run.start;
  }
  final fence = '`' * (longest + 1);
  return '$fence$language\n$code\n$fence';
}

Uint8List? _picture(Map<String, dynamic> data) {
  for (final type in ['png', 'jpeg', 'gif', 'webp']) {
    final value = _joined(data['image/$type']);
    if (value.isEmpty) continue;
    try {
      return base64Decode(value.replaceAll(RegExp(r'\s'), ''));
    } on FormatException {
      continue;
    }
  }
  return null;
}

final _terminalColor = RegExp('\x1b\\[[0-9;]*m');

/// Text shown of one output; a run can print megabytes.
const int _longestOutput = 20000;

NotebookOutput? _output(Map<String, dynamic> output) {
  final data = _map(output['data']);
  if (_picture(data) case final picture?) {
    return (picture: picture, markdown: null, text: null, failed: false);
  }
  final markdown = _joined(data['text/markdown']);
  if (markdown.isNotEmpty) {
    return (picture: null, markdown: markdown, text: null, failed: false);
  }
  final trace = _joined(output['traceback'], '\n');
  final error = trace.isNotEmpty
      ? trace
      : [output['ename'], output['evalue']].whereType<String>().join(': ');
  final plain = [
    error,
    _joined(output['text']),
    _joined(data['text/plain']),
    _joined(data['text/latex']),
  ].firstWhere((text) => text.isNotEmpty, orElse: () => '');
  // Output only a browser can draw is named rather than left out.
  if (plain.isEmpty && data.isEmpty) return null;
  final text = plain.replaceAll(_terminalColor, '').trimRight();
  return (
    picture: null,
    markdown: null,
    text: text.length > _longestOutput
        ? '${text.substring(0, _longestOutput)}…'
        : text,
    failed: error.isNotEmpty || output['name'] == 'stderr',
  );
}

/// Draws [cells]; the file as it is stays under Source.
FileRendererDescriptor notebookFileRenderer(List<NotebookCell> cells) =>
    FileRendererDescriptor(
      id: notebookFileRendererId,
      source: const BuiltInRendererSource(),
      modes: const {FileViewMode.source, FileViewMode.rendered},
      prepare: (request) => FileRenderPreparation(
        state: TranscriptCodeLineHighlighter(request.lines, language: 'json'),
      ),
      build: (context, request) => request.mode == FileViewMode.source
          ? FileSourceBody(
              lines: request.lines,
              surface: request.surface,
              tokens: request.tokens,
              anchorLine: request.anchorLine,
              spanBuilder: codeSpanBuilder(
                request.prepared as TranscriptCodeLineHighlighter?,
                request.tokens,
              ),
            )
          : SelectionArea(
              child: ListView.builder(
                key: const Key('file-notebook'),
                controller: request.surface.vertical,
                padding: const EdgeInsets.symmetric(vertical: 8),
                itemCount: cells.length,
                itemBuilder: (context, index) => Center(
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 760),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 16,
                        vertical: 8,
                      ),
                      child: _Cell(cell: cells[index], tokens: request.tokens),
                    ),
                  ),
                ),
              ),
            ),
    );

class _Cell extends StatelessWidget {
  const _Cell({required this.cell, required this.tokens});

  final NotebookCell cell;
  final AppTokens tokens;

  @override
  Widget build(BuildContext context) {
    final style = Theme.of(context).textTheme;
    // As Jupyter writes it, with a space for a cell that did not run.
    final run = '[${cell.run ?? ' '}]';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (cell.isCode)
          Padding(
            padding: const EdgeInsets.only(bottom: 4),
            child: Text(
              run,
              style: style.labelSmall?.copyWith(color: tokens.textTertiary),
            ),
          ),
        buildTranscriptMarkdownBody(cell.source),
        for (final picture in cell.pictures) _drawn(picture),
        for (final output in cell.outputs)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: switch (output) {
              (picture: final picture?, markdown: _, text: _, failed: _) =>
                _drawn(picture),
              (picture: _, markdown: final markdown?, text: _, failed: _) =>
                buildTranscriptMarkdownBody(markdown),
              _ => Text(
                (output.text ?? '').isEmpty
                    ? AppLocalizations.of(context).fileNotebookNotShown
                    : output.text!,
                style: style.bodySmall?.copyWith(
                  fontFamily: kMonoFontFamily,
                  fontFamilyFallback: kMonoFontFallback,
                  color: output.failed
                      ? tokens.statusError
                      : tokens.textSecondary,
                ),
              ),
            },
          ),
      ],
    );
  }

  // Charts are drawn for a white page.
  Widget _drawn(Uint8List bytes) => Align(
    alignment: Alignment.centerLeft,
    child: ColoredBox(
      color: Colors.white,
      child: Image.memory(
        bytes,
        gaplessPlayback: true,
        errorBuilder: (context, _, _) =>
            Text(AppLocalizations.of(context).fileNotebookNotShown),
      ),
    ),
  );
}
