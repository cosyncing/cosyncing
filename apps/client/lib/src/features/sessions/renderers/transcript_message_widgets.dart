part of 'message_renderer_registry.dart';

/// Fraction of the readable row a bubble occupies.
///
/// The inset is what makes left/right alignment legible — a full-width bubble
/// reads the same whoever sent it. It stays small because it multiplies the
/// row measure (`_ReadableColumn.maxWidth`); the previous 0.93 compounded with
/// an already-narrow row and cost about 80px on a wide window for no extra
/// signal.
const double _transcriptBubbleWidthFactor = 0.97;

class _TranscriptBubble extends StatelessWidget {
  const _TranscriptBubble({
    required this.icon,
    required this.title,
    required this.summary,
    required this.payloadRows,
    this.detailContent,
    this.isUserMessage = false,
    this.isQueued = false,
  });

  final IconData icon;
  final String title;
  final String summary;
  final List<MapEntry<String, Object?>> payloadRows;
  final Widget? detailContent;
  final bool isUserMessage;
  final bool isQueued;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final l10n = AppLocalizations.of(context);
    final accentColor = isUserMessage
        ? theme.colorScheme.primary
        : theme.colorScheme.primaryContainer;
    final backgroundColor = isUserMessage
        ? theme.colorScheme.primaryContainer.withValues(alpha: 0.75)
        : theme.colorScheme.surfaceContainerHighest;
    final timestamp = TranscriptMessageMetadataScope.timestampOf(context);
    final visibleRows = visibleTranscriptPayloadRows(
      summary: summary,
      rows: payloadRows,
    );

    return Opacity(
      opacity: isQueued ? 0.62 : 1,
      child: Align(
        alignment: isUserMessage ? Alignment.centerRight : Alignment.centerLeft,
        child: FractionallySizedBox(
          widthFactor: _transcriptBubbleWidthFactor,
          child: Card(
            color: backgroundColor,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Icon(icon, color: accentColor),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          title,
                          style: theme.textTheme.titleSmall?.copyWith(
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                      ),
                      if (isQueued)
                        _ToolMetadataChip(
                          key: const Key('queued-user-message-badge'),
                          label: l10n.sessionTurnQueuedBadge,
                        ),
                      if (timestamp != null) ...[
                        const SizedBox(width: 8),
                        Text(
                          _formatTranscriptTime(timestamp),
                          key: const Key('transcript-message-time'),
                          style: theme.textTheme.labelSmall?.copyWith(
                            color: theme.colorScheme.onSurfaceVariant,
                          ),
                        ),
                      ],
                    ],
                  ),
                  const SizedBox(height: 8),
                  _MarkdownBody(source: summary),
                  if (visibleRows.isNotEmpty) ...[
                    const SizedBox(height: 8),
                    const Divider(height: 1),
                    const SizedBox(height: 8),
                    for (final row in visibleRows)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 4),
                        child: _TranscriptDetailRow(row: row),
                      ),
                  ],
                  if (detailContent != null) ...[
                    const SizedBox(height: 8),
                    detailContent!,
                  ],
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Compact shared shell for an open permission request or question.
class _TranscriptBoxMessage extends StatelessWidget {
  const _TranscriptBoxMessage({
    required this.icon,
    required this.title,
    required this.payloadRows,
    this.summary,
    this.readOnlyHint,
    this.note,
    this.detailContent,
    this.payloadAsChips = false,
  });

  final IconData icon;
  final String title;
  final String? summary;
  final List<MapEntry<String, Object?>> payloadRows;
  final String? readOnlyHint;

  /// One quiet caption under the body, for a fact the card is about rather than
  /// a
  /// claim about its own state — which permission mode the tool was in, for
  /// instance. [readOnlyHint] is the other kind and stays visually distinct: a
  /// mode line and a read-only badge must not be confused for each other.
  final String? note;
  final Widget? detailContent;
  final bool payloadAsChips;

  @override
  Widget build(BuildContext context) {
    final timestamp = TranscriptMessageMetadataScope.timestampOf(context);
    final summary = this.summary?.trim();
    final hasSummary = summary != null && summary.isNotEmpty;
    final visibleRows = visibleTranscriptPayloadRows(
      summary: summary ?? '',
      rows: payloadRows,
    );
    final hasBody =
        hasSummary ||
        visibleRows.isNotEmpty ||
        readOnlyHint != null ||
        note != null ||
        detailContent != null;

    return Align(
      alignment: Alignment.centerLeft,
      child: FractionallySizedBox(
        widthFactor: 1,
        child: TranscriptBox(
          plain: true,
          tone: TranscriptBoxTone.neutral,
          icon: icon,
          title: title,
          trailing: timestamp == null
              ? null
              : Text(
                  _formatTranscriptTime(timestamp),
                  key: const Key('transcript-message-time'),
                  style: Theme.of(context).textTheme.labelSmall?.copyWith(
                    color: context.tokens.textSecondary,
                  ),
                ),
          body: hasBody
              ? Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    if (hasSummary) _MarkdownBody(source: summary),
                    if (readOnlyHint != null) ...[
                      if (hasSummary) const SizedBox(height: 4),
                      _ReadOnlyHint(
                        label: AppLocalizations.of(
                          context,
                        ).readOnlySuffix(readOnlyHint!),
                      ),
                    ],
                    if (note != null) ...[
                      if (hasSummary || readOnlyHint != null)
                        const SizedBox(height: 4),
                      Text(
                        note!,
                        key: const Key('transcript-message-note'),
                        style: Theme.of(context).textTheme.labelSmall?.copyWith(
                          color: context.tokens.textSecondary,
                        ),
                      ),
                    ],
                    if (visibleRows.isNotEmpty) ...[
                      if (hasSummary ||
                          readOnlyHint != null ||
                          note != null) ...[
                        const SizedBox(height: 8),
                        const Divider(height: 1),
                        const SizedBox(height: 8),
                      ],
                      if (payloadAsChips)
                        Wrap(
                          spacing: 8,
                          runSpacing: 4,
                          children: [
                            for (final row in visibleRows)
                              MetadataChip(
                                label:
                                    '${row.key}: '
                                    '${_stringifyPayloadValue(row.value)}',
                                maxWidth: 280,
                              ),
                          ],
                        )
                      else
                        for (final row in visibleRows)
                          Padding(
                            padding: const EdgeInsets.only(bottom: 4),
                            child: _TranscriptDetailRow(row: row),
                          ),
                    ],
                    if (detailContent != null) ...[
                      if (hasSummary ||
                          readOnlyHint != null ||
                          visibleRows.isNotEmpty)
                        const SizedBox(height: 8),
                      detailContent!,
                    ],
                  ],
                )
              : null,
        ),
      ),
    );
  }
}

/// Permission details stay compact by default but remain fully inspectable.
///
/// Commands and reasons can be long and may contain newlines. A metadata chip
/// intentionally ellipsizes that content, so permission cards use this explicit
/// disclosure instead and keep the full text selectable.
class _PermissionRequestDetail extends StatefulWidget {
  const _PermissionRequestDetail({required this.detail, this.action});

  final String? detail;
  final Widget? action;

  @override
  State<_PermissionRequestDetail> createState() =>
      _PermissionRequestDetailState();
}

class _PermissionRequestDetailState extends State<_PermissionRequestDetail> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final detail = widget.detail?.trim();
    final hasDetail = detail != null && detail.isNotEmpty;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (hasDetail) ...[
          TextButton.icon(
            key: const Key('session-permission-detail-toggle'),
            onPressed: () => setState(() => _expanded = !_expanded),
            icon: Icon(
              _expanded ? Icons.expand_less : Icons.expand_more,
              size: 18,
            ),
            label: Text(
              _expanded
                  ? l10n.sessionRequestHideDetails
                  : l10n.sessionRequestShowDetails,
            ),
          ),
          if (_expanded) ...[
            const SizedBox(height: 4),
            SelectionArea(
              child: Text(
                detail,
                key: const Key('session-permission-full-detail'),
                style: Theme.of(context).textTheme.bodySmall?.copyWith(
                  fontFamily: kMonoFontFamily,
                  fontFamilyFallback: kMonoFontFallback,
                ),
              ),
            ),
          ],
        ],
        if (hasDetail && widget.action != null) const SizedBox(height: 8),
        if (widget.action != null) widget.action!,
      ],
    );
  }
}

/// One delivered or sent file.
///
/// A file from the agent is a row like its other work, opened by tapping it. A
/// file the user SENT (one carrying a `userMessageKey`) reads user-side:
/// right-aligned on the user surface color. That is the fallback for a linked
/// file whose prompt is outside the retained window, and for the display modes
/// that draw files as rows of their own.
class _TranscriptArtifactRow extends StatelessWidget {
  const _TranscriptArtifactRow({
    required this.message,
    this.action,
    this.onTap,
    this.status,
  });

  final AgentMessage message;
  final Widget? action;

  /// Opens the file, when it can be opened now.
  final VoidCallback? onTap;

  /// How an open or download of the file is going.
  final Widget? status;

  @override
  Widget build(BuildContext context) {
    if (message.isUserAttachment) {
      return Align(
        alignment: Alignment.centerRight,
        child: _BubbleMeasure(
          child: Container(
            decoration: BoxDecoration(
              color: context.tokens.surface2,
              borderRadius: BorderRadius.circular(context.tokens.radiusLg),
            ),
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            child: _UserAttachmentView(message: message, action: action),
          ),
        ),
      );
    }
    final l10n = AppLocalizations.of(context);
    final descriptor = SessionArtifactDescriptor.fromMessage(message);
    final name = _text(descriptor?.name) ?? _text(descriptor?.path);
    // Only a file the AGENT handed over says so. A file it merely wrote and
    // the broker surfaced has the same actions but makes no such claim.
    final facts = [
      if (descriptor?.proactive ?? false) l10n.sessionArtifactSentToYou,
      if (descriptor?.size case final int size) formatFileSize(l10n, size),
    ];
    final mime = descriptor?.mimeType?.toLowerCase() ?? '';
    return _TranscriptRow(
      key: const Key('transcript-file-row'),
      icon: mime.startsWith('image/')
          ? Icons.image_outlined
          : Icons.insert_drive_file_outlined,
      iconLabel: onTap == null ? null : l10n.openFile,
      title: name ?? l10n.sessionArtifactUntitled,
      detail: facts.isEmpty ? null : facts.reduce(l10n.toolSummarySeparator),
      onTap: onTap,
      tapKey: ValueKey(
        'session-detail-chat-artifact-open-${descriptor?.actionStateKey}',
      ),
      action: action,
      body: status,
    );
  }

  static String? _text(String? value) {
    final trimmed = value?.trim();
    return trimmed == null || trimmed.isEmpty ? null : trimmed;
  }
}

String _formatTranscriptTime(int timestamp) {
  final dateTime = DateTime.fromMillisecondsSinceEpoch(timestamp);
  final hour = dateTime.hour.toString().padLeft(2, '0');
  final minute = dateTime.minute.toString().padLeft(2, '0');
  return '$hour:$minute';
}

class _TaskListDetailSection extends StatelessWidget {
  const _TaskListDetailSection({required this.items});

  final List<_TaskListItem> items;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final l10n = AppLocalizations.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        for (final item in items)
          Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Icon(
                  _taskIcon(item.status),
                  size: 16,
                  color: theme.colorScheme.onSurfaceVariant,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    _taskLine(l10n, item),
                    style: theme.textTheme.bodySmall,
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }
}

class _ActivityChildrenSection extends StatelessWidget {
  const _ActivityChildrenSection({required this.children});

  final List<_ActivityChild> children;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final l10n = AppLocalizations.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          l10n.activityChildren,
          style: theme.textTheme.labelLarge,
        ),
        const SizedBox(height: 6),
        for (final child in children)
          Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Icon(
                  _activityIcon(child.status),
                  size: 16,
                  color: theme.colorScheme.onSurfaceVariant,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    _activityChildLine(l10n, child),
                    style: theme.textTheme.bodySmall,
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }
}

IconData _taskIcon(String status) {
  return switch (status) {
    'done' => Icons.check_circle_outline,
    'in-progress' => Icons.radio_button_checked,
    'cancelled' => Icons.cancel_outlined,
    _ => Icons.radio_button_unchecked,
  };
}

String _taskLine(AppLocalizations l10n, _TaskListItem item) {
  final pieces = <String>[item.title, _taskStatusLabel(l10n, item.status)];
  if (item.priority != null) {
    pieces.add(l10n.priorityLabel(item.priority!));
  }
  if (item.detail != null) {
    pieces.add(item.detail!);
  }
  return pieces.join(' - ');
}

IconData _activityIcon(String status) {
  return switch (status) {
    'done' => Icons.check_circle_outline,
    'running' => Icons.play_circle_outline,
    'error' => Icons.error_outline,
    _ => Icons.pending_outlined,
  };
}

String _activityChildLine(
  AppLocalizations l10n,
  _ActivityChild child,
) {
  final pieces = <String>[
    child.title,
    _taskStatusLabel(l10n, child.status),
  ];
  if (child.phase != null) {
    pieces.add(child.phase!);
  }
  final elapsed = _formatDuration(child.elapsedMs);
  if (elapsed != null) {
    pieces.add(elapsed);
  }
  return pieces.join(' - ');
}

String _taskStatusLabel(
  AppLocalizations l10n,
  String status,
) => switch (status) {
  'done' => l10n.done,
  'in-progress' => l10n.inProgress,
  'cancelled' || 'canceled' => l10n.canceled,
  _ => l10n.pending,
};

class _TranscriptDetailRow extends StatelessWidget {
  const _TranscriptDetailRow({required this.row});

  final MapEntry<String, Object?> row;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Text.rich(
        TextSpan(
          children: [
            TextSpan(
              text: '${toolFieldWords(row.key)}: ',
              style: theme.textTheme.labelSmall?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
            TextSpan(
              text: _stringifyPayloadValue(row.value),
              style: theme.textTheme.bodySmall,
            ),
          ],
        ),
      ),
    );
  }
}
