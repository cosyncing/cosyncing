import 'package:cosyncing_client/src/features/sessions/artifacts/file_html_view.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_renderers.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_source_body.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_artifact_preview_html_policy.dart';
import 'package:cosyncing_client/src/features/sessions/renderers/transcript_code_highlighter.dart';
import 'package:flutter/widgets.dart';

/// Registry id of the HTML renderer.
const String htmlFileRendererId = 'html';

/// Self-contained interactive HTML on platforms with an embedded browser.
FileRendererDescriptor htmlFileRenderer() => FileRendererDescriptor(
  id: htmlFileRendererId,
  source: const BuiltInRendererSource(),
  extensions: const {'html', 'htm', 'xhtml'},
  mimeTypes: const {'text/html', 'application/xhtml+xml'},
  modes: canRenderHtmlInPane
      ? const {FileViewMode.source, FileViewMode.rendered}
      : const {FileViewMode.source},
  granted: canRenderHtmlInPane
      ? const {FileRenderCapability.interactiveFrame}
      : const {},
  prepare: (request) => FileRenderPreparation(
    state: _PreparedHtml(
      canRenderHtmlInPane &&
              !request.truncated &&
              request.content is TextFileContent
          ? InteractiveHtmlDocument((request.content as TextFileContent).text)
          : null,
    ),
    notice: canRenderHtmlInPane ? null : FileRenderNotice.htmlSourceOnly,
  ),
  build: _buildHtml,
);

/// One document's rendered face, and its source once that is shown.
final class _PreparedHtml {
  _PreparedHtml(this.document);

  final InteractiveHtmlDocument? document;
  TranscriptCodeLineHighlighter? _source;

  TranscriptCodeLineHighlighter sourceOf(List<String> lines) =>
      _source ??= TranscriptCodeLineHighlighter(lines, language: 'html');
}

Widget _buildHtml(BuildContext context, FileRenderRequest request) {
  final prepared = request.prepared! as _PreparedHtml;
  if (request.mode == FileViewMode.source ||
      !canRenderHtmlInPane ||
      request.truncated) {
    return FileSourceBody(
      lines: request.lines,
      surface: request.surface,
      tokens: request.tokens,
      anchorLine: request.anchorLine,
      spanBuilder: codeSpanBuilder(
        prepared.sourceOf(request.lines),
        request.tokens,
      ),
    );
  }
  return buildInteractiveHtmlView(
    key: ValueKey('file-viewer-html:${request.path}'),
    onError: request.onRenderFailed,
    document: prepared.document!,
    storage: request.documentStorage,
  );
}
