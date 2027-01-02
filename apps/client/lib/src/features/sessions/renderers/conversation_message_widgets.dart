part of 'message_renderer_registry.dart';

/// Markdown shown in a prompt or reply. Find in session searches this same
/// text, never an entire wire payload or a tool's hidden output.
String? conversationMessageText(AgentMessage message) => switch (message.type) {
  AgentMessageType.userMessage => _firstPayloadValue(
    message: message,
    preferredKeys: const ['content', 'text', 'message'],
  ),
  AgentMessageType.modelOutput =>
    message.modelOutputText ?? message.modelOutputDelta,
  _ => null,
};

/// Right-aligned user bubble for a conversation turn.
///
/// Authorship is carried by alignment and surface colour alone — no person icon
/// and no `User message` header. A queued prompt is dimmed and tagged.
///
/// [attachments] are the file artifacts the user SENT WITH this prompt. They
/// render inside the bubble, under the text, because they are the user's own
/// material — rendering them as standalone artifact cards read as agent
/// deliverables. A prompt that was only an attachment carries no text and then
/// renders no body at all. Files the server handed over by path are named in a
/// note at the end of the text ([_splitFileNote]) and render as chips as well.
class _ConversationUserBubble extends StatelessWidget {
  const _ConversationUserBubble({
    required this.message,
    this.attachments = const [],
    this.attachmentActionBuilder,
  });

  final AgentMessage message;
  final List<AgentMessage> attachments;
  final Widget? Function(AgentMessage attachment)? attachmentActionBuilder;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final queued = message.userMessageQueued;
    final sent = _splitFileNote(conversationMessageText(message) ?? '');
    final drawn = {
      for (final attachment in attachments)
        SessionArtifactDescriptor.fromMessage(attachment)?.name,
    };
    final waiting = message.raw[kOptimisticFileNames];
    final files = [
      if (waiting is List<String>)
        for (final name in waiting) (name: name, path: null),
      for (final file in sent.files)
        if (!drawn.contains(file.name)) file,
    ];
    final hasBody =
        sent.body.trim().isNotEmpty || (attachments.isEmpty && files.isEmpty);
    return Align(
      alignment: Alignment.centerRight,
      child: Opacity(
        opacity: queued ? 0.62 : 1,
        child: _BubbleMeasure(
          child: Container(
            decoration: BoxDecoration(
              color: context.tokens.surface2,
              borderRadius: BorderRadius.circular(context.tokens.radiusLg),
            ),
            padding: const EdgeInsets.symmetric(
              horizontal: 12,
              vertical: 8,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: [
                if (queued) ...[
                  _ToolMetadataChip(
                    key: const Key('queued-user-message-badge'),
                    label: l10n.sessionTurnQueuedBadge,
                  ),
                  const SizedBox(height: 4),
                ],
                if (hasBody) _MarkdownBody(source: sent.body),
                if (message.bodyTruncated)
                  const _BodyTruncatedNote(
                    key: Key('user-message-body-truncated'),
                  ),
                for (var index = 0; index < attachments.length; index++)
                  Padding(
                    padding: EdgeInsets.only(
                      top: hasBody || index > 0 ? 8 : 0,
                    ),
                    child: _UserAttachmentView(
                      key: Key('user-attachment-$index'),
                      message: attachments[index],
                      action: attachmentActionBuilder?.call(
                        attachments[index],
                      ),
                    ),
                  ),
                for (final (index, file) in files.indexed)
                  Padding(
                    padding: EdgeInsets.only(
                      top: hasBody || attachments.isNotEmpty || index > 0
                          ? 8
                          : 0,
                    ),
                    child: _UserAttachmentChip(
                      name: file.name,
                      path: file.path,
                    ),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// The note a server adds to a prompt when it hands files over by path. The
/// adapters do not agree on the dash or on the arrow.
final _fileNote = RegExp(
  r'\s*Attached file\(s\) [—-] read them from these paths:\n'
  r'((?:- .+ (?:→|->) `[^`\n]+`\n?)+)$',
);
final _fileNoteRow = RegExp(
  r'^- (.+?)(?: \([^()]*\))? (?:→|->) `([^`\n]+)`$',
  multiLine: true,
);

/// A prompt's own words, apart from the files that note names.
({String body, List<({String name, String? path})> files}) _splitFileNote(
  String text,
) {
  final note = _fileNote.firstMatch(text);
  if (note == null) return (body: text, files: const []);
  return (
    body: text.substring(0, note.start),
    files: [
      for (final row in _fileNoteRow.allMatches(note[1]!))
        (name: row[1]!, path: row[2]!),
    ],
  );
}

/// Caps the bubble at 96% of a phone row and 88% of a wider one.
///
/// A render object rather than a `LayoutBuilder`: the fraction only depends on
/// the incoming constraints, so there is nothing to rebuild during layout.
class _BubbleMeasure extends SingleChildRenderObjectWidget {
  const _BubbleMeasure({required super.child});

  @override
  RenderObject createRenderObject(BuildContext context) =>
      _RenderBubbleMeasure();
}

class _RenderBubbleMeasure extends RenderProxyBox {
  BoxConstraints _childConstraints(BoxConstraints constraints) {
    final available = constraints.maxWidth;
    if (!available.isFinite) return constraints;
    final cap = available * (available < 600 ? 0.96 : 0.88);
    return constraints.copyWith(
      minWidth: math.min(constraints.minWidth, cap),
      maxWidth: cap,
    );
  }

  @override
  void performLayout() {
    final child = this.child;
    if (child == null) {
      size = constraints.smallest;
      return;
    }
    child.layout(_childConstraints(constraints), parentUsesSize: true);
    size = constraints.constrain(child.size);
  }

  @override
  Size computeDryLayout(BoxConstraints constraints) {
    final child = this.child;
    if (child == null) return constraints.smallest;
    return constraints.constrain(
      child.getDryLayout(_childConstraints(constraints)),
    );
  }
}

/// One artifact the user sent with a prompt, drawn inside the user bubble.
///
/// An image with a resolvable source gets an inline, height-bounded preview;
/// everything else — and any image whose bytes will not decode — gets a compact
/// chip. The per-artifact action stays reachable in both.
class _UserAttachmentView extends StatelessWidget {
  const _UserAttachmentView({required this.message, this.action, super.key});

  final AgentMessage message;
  final Widget? action;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final descriptor = SessionArtifactDescriptor.fromMessage(message);
    final descriptorName = descriptor?.name?.trim();
    final descriptorPath = descriptor?.path?.trim();
    final name = (descriptorName?.isNotEmpty ?? false)
        ? descriptorName!
        : (descriptorPath?.isNotEmpty ?? false)
        ? descriptorPath!
        : l10n.sessionArtifactUntitled;
    final size = descriptor?.size;
    final image = _userAttachmentImage(descriptor);
    final chip = _UserAttachmentChip(name: name, size: size);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.end,
      mainAxisSize: MainAxisSize.min,
      children: [
        if (image == null)
          chip
        else
          ClipRRect(
            borderRadius: BorderRadius.circular(tokens.radiusMd),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxHeight: 240),
              child: Image(
                key: const Key('user-attachment-image'),
                image: image,
                fit: BoxFit.contain,
                semanticLabel: name,
                errorBuilder: (context, error, stack) => chip,
              ),
            ),
          ),
        if (action case final action?) ...[
          const SizedBox(height: 4),
          action,
        ],
      ],
    );
  }
}

/// Compact name/size chip for a non-image (or undecodable) user attachment.
///
/// With a [path] the name opens that file, where the server allows reading it.
class _UserAttachmentChip extends StatelessWidget {
  const _UserAttachmentChip({required this.name, this.size, this.path});

  final String name;
  final int? size;
  final String? path;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final nameStyle = theme.textTheme.bodySmall?.copyWith(
      color: tokens.textPrimary,
      fontWeight: FontWeight.w600,
    );
    return DecoratedBox(
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(tokens.radiusSm),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              Icons.insert_drive_file_outlined,
              size: 16,
              color: tokens.textSecondary,
            ),
            const SizedBox(width: 8),
            Flexible(
              child: path == null
                  ? Text(
                      name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: nameStyle,
                    )
                  : _TranscriptFileLink(
                      reference: SessionFileReference(rawPath: path!),
                      text: name,
                      style: nameStyle,
                      showGlyph: false,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
            ),
            if (size case final size?) ...[
              const SizedBox(width: 8),
              Text(
                formatFileSize(l10n, size),
                style: theme.textTheme.labelSmall?.copyWith(
                  color: tokens.textTertiary,
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// Resolves an inline preview source for a user attachment, or `null`.
///
/// Only an image mime with a usable source previews. A `data:` URI is decoded
/// locally; a broker URL is fetched. Anything else falls through to the chip
/// rather than rendering a broken box.
ImageProvider<Object>? _userAttachmentImage(
  SessionArtifactDescriptor? descriptor,
) {
  if (descriptor == null) return null;
  final mime = descriptor.mimeType?.trim().toLowerCase() ?? '';
  if (!mime.startsWith('image/')) return null;
  final source = descriptor.downloadSourceUrl;
  if (source == null || source.isEmpty) return null;
  if (descriptor.isInlineDataUrl) {
    try {
      return MemoryImage(UriData.parse(source).contentAsBytes());
    } on Object {
      return null;
    }
  }
  final uri = Uri.tryParse(source);
  if (uri == null || !(uri.isScheme('http') || uri.isScheme('https'))) {
    return null;
  }
  return NetworkImage(source);
}

/// Continuous left-aligned model-output surface for a conversation turn.
class _ConversationModelOutput extends StatelessWidget {
  const _ConversationModelOutput({required this.message});

  final AgentMessage message;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final text =
        conversationMessageText(message) ?? l10n.sessionTurnModelOutputFallback;
    return Align(
      alignment: Alignment.centerLeft,
      child: message.bodyTruncated
          ? Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                _MarkdownBody(source: text),
                const _BodyTruncatedNote(
                  key: Key('model-output-body-truncated'),
                ),
              ],
            )
          : _MarkdownBody(source: text),
    );
  }
}

/// Quiet expandable thinking row for a conversation turn.
class _ConversationThinkingRow extends StatelessWidget {
  const _ConversationThinkingRow({required this.message});

  final AgentMessage message;

  @override
  Widget build(BuildContext context) {
    final content =
        _firstPayloadValue(
          message: message,
          preferredKeys: const ['content', 'thought', 'text', 'status'],
        ) ??
        '';
    return _DisclosureRow(
      icon: Icons.psychology_outlined,
      title: AppLocalizations.of(context).sessionTurnThinkingLabel,
      tapKey: const Key('conversation-thinking-toggle'),
      body: content.trim().isEmpty
          ? null
          : (context) => _QuietBody(
              children: [
                _MarkdownBody(source: content),
                if (message.bodyTruncated)
                  const _BodyTruncatedNote(
                    key: Key('thinking-body-truncated'),
                  ),
              ],
            ),
    );
  }
}

/// The opened body of a background row: gray like the row it belongs to.
class _QuietBody extends StatelessWidget {
  const _QuietBody({required this.children});

  final List<Widget> children;

  @override
  Widget build(BuildContext context) => DefaultTextStyle.merge(
    style: TextStyle(color: context.tokens.textSecondary),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: children,
    ),
  );
}

/// Where a row's text came from, over that text.
class _RowOrigin extends StatelessWidget {
  const _RowOrigin(this.origin, {super.key});

  final String origin;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(bottom: 4),
    child: Text(
      origin,
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: Theme.of(context).textTheme.labelSmall?.copyWith(
        color: context.tokens.textSecondary,
      ),
    ),
  );
}

/// Says that the adapter clipped the text above it.
class _ShortenedNote extends StatelessWidget {
  const _ShortenedNote({super.key});

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(top: 4),
    child: Text(
      AppLocalizations.of(context).transcriptContextTruncated,
      style: Theme.of(context).textTheme.labelSmall?.copyWith(
        color: context.tokens.textSecondary,
        fontStyle: FontStyle.italic,
      ),
    ),
  );
}

/// Localized note under a body the broker shortened to fit bounded history.
class _BodyTruncatedNote extends StatelessWidget {
  const _BodyTruncatedNote({super.key});

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.only(top: 4),
      child: Text(
        AppLocalizations.of(context).sessionTurnBodyTruncated,
        style: theme.textTheme.labelSmall?.copyWith(
          color: theme.colorScheme.onSurfaceVariant,
        ),
      ),
    );
  }
}

class _ReadOnlyHint extends StatelessWidget {
  const _ReadOnlyHint({required this.label});

  final String label;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final tokens = context.tokens;
    return DecoratedBox(
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(tokens.radiusSm),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              Icons.lock_outline,
              size: 14,
              color: theme.colorScheme.onSurfaceVariant,
            ),
            const SizedBox(width: 8),
            Text(
              label,
              style: theme.textTheme.labelSmall?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
                fontWeight: FontWeight.w600,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Collapsed row for agent-visible context the user never typed.
///
/// Quiet by default and expandable on demand: this material is background the
/// agent was handed, not something the reader has to act on, and at session
/// open there can be several of them in a row. So the closed row is a plain
/// word and shows no line of the material, which is often raw markup.
///
/// The origin is an unedited provider identifier such as
/// `@deepseek-ai/dsh-system-prompt`. It belongs to the reader who opened the
/// row and asked where the material came from, so it appears above the body.
///
/// The material itself is kept whole, and when the adapter had to clip it the
/// row says so in words instead of just stopping.
class _ContextInjectionRow extends StatelessWidget {
  const _ContextInjectionRow({required this.message});

  final AgentMessage message;

  @override
  Widget build(BuildContext context) {
    final injected = message.contextInjection;
    if (injected == null) return const SizedBox.shrink();
    return _DisclosureRow(
      icon: Icons.article_outlined,
      title: AppLocalizations.of(context).transcriptContextLabel,
      tapKey: const Key('transcript-context-toggle'),
      body: (context) => _QuietBody(
        children: [
          _RowOrigin(
            injected.source,
            key: const Key('transcript-context-source'),
          ),
          _MarkdownBody(source: injected.body),
          if (injected.truncated)
            const _ShortenedNote(key: Key('transcript-context-truncated')),
        ],
      ),
    );
  }
}

/// A message the user sent from the app into a turn that was already running,
/// as a server up to 0.19.0 reports it. Newer servers send a user message.
///
/// The closed row shows the first line of what was sent. Opened, it shows the
/// text whole and the route it came by.
class _SteeringRow extends StatelessWidget {
  const _SteeringRow({required this.message});

  final AgentMessage message;

  @override
  Widget build(BuildContext context) {
    final steered = message.steeringMessage;
    if (steered == null) return const SizedBox.shrink();
    return _DisclosureRow(
      icon: Icons.subdirectory_arrow_right_outlined,
      title: AppLocalizations.of(context).transcriptSteeringLabel,
      detail: _rowPreview(steered.text),
      detailIsPreview: true,
      tapKey: const Key('transcript-steering-toggle'),
      body: (context) => Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _RowOrigin(
            steered.source,
            key: const Key('transcript-steering-source'),
          ),
          _MarkdownBody(source: steered.text),
          const _RowFacts(),
        ],
      ),
    );
  }
}

/// A message or report from another session or from a subagent.
///
/// It is neither a prompt nor a queued send, so it is no bubble. The closed row
/// names the sender and shows the first line; long reports open on demand.
class _PeerMessageRow extends StatelessWidget {
  const _PeerMessageRow({required this.message});

  final AgentMessage message;

  @override
  Widget build(BuildContext context) {
    final peer = message.peerMessage;
    if (peer == null) return const SizedBox.shrink();
    final l10n = AppLocalizations.of(context);
    final fromSession = peer.senderKind == 'session';
    final name =
        peer.from ??
        (fromSession
            ? l10n.transcriptPeerAnotherSession
            : l10n.transcriptPeerSubagent);
    return _DisclosureRow(
      icon: Icons.forum_outlined,
      title: peer.handback
          ? l10n.transcriptPeerReportFrom(name)
          : l10n.transcriptPeerMessageFrom(name),
      detail: _rowPreview(peer.body),
      detailIsPreview: true,
      tapKey: const Key('transcript-peer-toggle'),
      body: (context) => Column(
        key: const Key('transcript-peer-body'),
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          _RowOrigin(
            fromSession
                ? l10n.transcriptPeerSessionOrigin
                : l10n.transcriptPeerAgentOrigin,
          ),
          if (peer.body.trim().isEmpty)
            Text(l10n.transcriptPeerEmptyReport)
          else
            _MarkdownBody(source: peer.body),
          if (peer.truncated) const _ShortenedNote(),
          const _RowFacts(),
        ],
      ),
    );
  }
}
