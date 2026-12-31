part of 'message_renderer_registry.dart';

/// Code of up to this many lines has no header line above it.
const int _kShortCodeLines = 6;

/// Boxed monospace block used for terminal output and fenced code blocks.
///
/// Uses a plain [Text] rather than [SelectableText]: every transcript message
/// already sits inside the transcript-level [SelectionArea], and a nested
/// [SelectableText] would create its own selection island that a drag starting
/// in surrounding prose could not extend into.
class _MonospaceDetailSection extends StatelessWidget {
  const _MonospaceDetailSection({
    required this.sourceId,
    required this.text,
    this.keyPrefix = 'terminal-output-body',
    this.codeLanguage,
    this.cacheHighlight = true,
    this.stream,
  });

  final String sourceId;
  final String text;

  /// Fenced-code language label. Null keeps terminal output unhighlighted.
  final String? codeLanguage;

  /// Key namespace. Defaults to the terminal-output value so existing keys are
  /// unchanged; markdown code blocks pass their own prefix.
  final String keyPrefix;

  /// Whether the highlighted runs are kept in [transcriptRenderCache]: not
  /// for a block still streaming in, whose every version would push out one
  /// that is done.
  final bool cacheHighlight;

  /// Reads [text] on from the version shown before it, for a block still
  /// streaming in. Such a block stays out of the cache.
  final TranscriptCodeStreamHighlighter? stream;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final tokens = context.tokens;
    final language = codeLanguage;
    if (language == null) {
      // Preserve the established terminal/structured-message rendering path.
      return Container(
        key: ValueKey('$keyPrefix-$sourceId'),
        width: double.infinity,
        decoration: BoxDecoration(
          color: theme.colorScheme.surface,
          borderRadius: BorderRadius.circular(tokens.radiusMd),
        ),
        padding: const EdgeInsets.all(8),
        child: Text(
          text,
          style: theme.textTheme.bodySmall?.copyWith(
            fontFamily: kMonoFontFamily,
            fontFamilyFallback: kMonoFontFallback,
            height: 1.2,
          ),
        ),
      );
    }
    final platform = theme.platform;
    final headerExtent =
        platform == TargetPlatform.android || platform == TargetPlatform.iOS
        ? 40.0
        : 32.0;
    final baseStyle = (theme.textTheme.bodySmall ?? const TextStyle()).copyWith(
      color: tokens.textPrimary,
      fontFamily: kMonoFontFamily,
      fontFamilyFallback: kMonoFontFallback,
      height: 1.5,
    );
    final work = debugTranscriptRenderWork;
    final stopwatch = work == null ? null : (Stopwatch()..start());
    final stream = this.stream;
    final result = stream != null
        ? (tokens: stream.highlight(text).tokens, hit: false)
        : transcriptRenderCache.code(
            text,
            language: language,
            keep: cacheHighlight,
          );
    final highlighted = result.tokens;
    if (work != null) {
      if (result.hit) {
        work.codeCacheHits += 1;
      } else {
        work
          ..codeHighlights += 1
          ..codeHighlightedUnits += stream?.readUnits ?? text.length
          ..codeHighlightMicros += stopwatch!.elapsedMicroseconds;
      }
    }
    final copy = IconButton(
      key: ValueKey('$keyPrefix-$sourceId-copy'),
      tooltip: AppLocalizations.of(context).transcriptCodeCopy,
      onPressed: () => unawaited(_copyExactSource(context)),
      icon: const Icon(Icons.content_copy, size: 14),
      style: IconButton.styleFrom(
        foregroundColor: tokens.textSecondary,
        padding: EdgeInsets.zero,
        minimumSize: Size.square(headerExtent),
        maximumSize: Size.square(headerExtent),
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
      ),
    );
    final code = Text.rich(
      key: ValueKey('$keyPrefix-$sourceId-code'),
      TextSpan(
        style: baseStyle,
        children: [
          for (final token in highlighted)
            TextSpan(
              text: token.text,
              style: transcriptCodeStyle(baseStyle, token.kind, tokens),
            ),
        ],
      ),
    );
    // A few lines say themselves what they are. Longer code names its
    // language above it.
    final short = '\n'.allMatches(text.trimRight()).length < _kShortCodeLines;
    return Container(
      key: ValueKey('$keyPrefix-$sourceId'),
      width: double.infinity,
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(
        color: tokens.surface2,
        borderRadius: BorderRadius.circular(tokens.radiusMd),
      ),
      child: short
          ? Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(14, 11, 0, 11),
                    child: code,
                  ),
                ),
                Padding(
                  padding: const EdgeInsets.all(2),
                  child: SelectionContainer.disabled(child: copy),
                ),
              ],
            )
          : Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                // The header carries chrome, not source: keep it out of the
                // transcript-level SelectionArea so a cross-message drag
                // copies exactly the authored code and prose.
                SelectionContainer.disabled(
                  child: SizedBox(
                    key: ValueKey('$keyPrefix-$sourceId-header'),
                    height: headerExtent,
                    child: Row(
                      children: [
                        const SizedBox(width: 14),
                        Expanded(
                          child: language.isEmpty
                              ? const SizedBox.shrink()
                              : Text(
                                  language,
                                  key: ValueKey(
                                    '$keyPrefix-$sourceId-language',
                                  ),
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: theme.textTheme.labelSmall?.copyWith(
                                    color: tokens.textSecondary,
                                  ),
                                ),
                        ),
                        copy,
                      ],
                    ),
                  ),
                ),
                Padding(
                  padding: const EdgeInsets.fromLTRB(14, 0, 14, 11),
                  child: code,
                ),
              ],
            ),
    );
  }

  /// Copies the exact authored fence body — the same string the parser
  /// preserved byte-for-byte — through the app's one clipboard path.
  Future<void> _copyExactSource(BuildContext context) async {
    final confirmation = AppLocalizations.of(context).transcriptCodeCopied;
    final messenger = ScaffoldMessenger.maybeOf(context);
    await Clipboard.setData(ClipboardData(text: text));
    messenger?.showSnackBar(SnackBar(content: Text(confirmation)));
  }
}
