part of 'message_renderer_registry.dart';

Widget _modelOutputMessageRenderer(BuildContext context, AgentMessage message) {
  final l10n = AppLocalizations.of(context);
  return _TranscriptBubble(
    icon: Icons.smart_toy_outlined,
    title: l10n.modelOutput,
    summary:
        message.modelOutputText ??
        message.modelOutputDelta ??
        l10n.modelOutputReceived,
    payloadRows: _modelOutputPayloadRows(message),
  );
}

/// Builds payload rows for a `model-output` message.
///
/// Deliberately empty. The canonical broker fields are `text`, `delta`, `final`
/// and `key`: the first two are already the bubble body, and the last two are
/// stream bookkeeping and a de-duplication id — none of them are content a
/// reader needs, and rendering them duplicated every answer underneath itself.
/// The typed [AgentMessageModelOutput] accessors still back the body and the
/// per-message Details dialog.
///
/// Governing doc:
/// `docs/architecture/client-ui.md`
/// (section "Flutter Integration Direction" - typed accessor adoption).
List<MapEntry<String, Object?>> _modelOutputPayloadRows(
  AgentMessage message,
) {
  return const [];
}

Widget _thinkingMessageRenderer(BuildContext context, AgentMessage message) =>
    _ConversationThinkingRow(message: message);

Widget _statusMessageRenderer(BuildContext context, AgentMessage message) {
  final l10n = AppLocalizations.of(context);
  return _TranscriptRow(
    key: const Key('transcript-status-line'),
    icon: Icons.info_outline,
    tone: _TranscriptRowTone.quiet,
    title:
        _firstPayloadValue(
          message: message,
          preferredKeys: const ['status', 'state', 'message'],
        ) ??
        l10n.statusUpdated,
  );
}

Widget _toolCallMessageRenderer(BuildContext context, AgentMessage message) {
  return _ToolMessageCard(
    key: ValueKey(
      'tool-message-${message.toolCallId ?? identityHashCode(message)}-'
      '${ToolDisplayModeScope.expansionRevisionOf(context)}',
    ),
    call: message,
    result: null,
    initiallyExpanded: ToolDisplayModeScope.toolsExpandedOf(context) ?? false,
  );
}

Widget _toolResultMessageRenderer(BuildContext context, AgentMessage message) {
  return _ToolMessageCard(
    key: ValueKey(
      'tool-message-${message.toolCallId ?? identityHashCode(message)}-'
      '${ToolDisplayModeScope.expansionRevisionOf(context)}',
    ),
    call: null,
    result: message,
    initiallyExpanded: ToolDisplayModeScope.toolsExpandedOf(context) ?? false,
  );
}

Widget _fsEditMessageRenderer(BuildContext context, AgentMessage message) {
  final l10n = AppLocalizations.of(context);
  final path = _firstPayloadValue(
    message: message,
    preferredKeys: const ['path', 'name'],
  );
  return _recordRow(
    icon: Icons.edit_outlined,
    title: path == null
        ? l10n.filesystemEdit
        : l10n.toolRowEdited(toolPathName(path)),
    summary: path == null
        ? _firstPayloadValue(
                message: message,
                preferredKeys: const ['patch', 'status'],
              ) ??
              l10n.filesystemEditEvent
        : toolPathFolder(path),
    fields: _collectPayloadRows(
      message: message,
      preferredKeys: const ['path', 'status', 'oldValue', 'newValue'],
    ),
  );
}

Widget _fileArtifactMessageRenderer(
  BuildContext context,
  AgentMessage message, {
  Widget? action,
  VoidCallback? onTap,
  Widget? status,
}) {
  return _TranscriptArtifactRow(
    message: message,
    action: action,
    onTap: onTap,
    status: status,
  );
}

/// One quiet sentence for each reason the broker lets a held call go.
///
/// The reason is the broker's fact and the sentence is the client's, which is
/// why the
/// wire carries a code and not a message: a released prompt is exactly the case
/// where
/// the app has to explain itself, and translated copy is the only version a
/// reader can
/// act on. An unrecognized code earns nothing, so it returns null and the card
/// keeps
/// its ordinary title rather than asserting a reason nobody checked.
String? _permissionReleaseSummary(AppLocalizations l10n, AgentMessage message) {
  return switch (message.permissionReleaseReason) {
    PermissionReleaseReason.modeBypassPermissions =>
      l10n.sessionRequestReleaseModeBypass,
    PermissionReleaseReason.modeUnknown =>
      l10n.sessionRequestReleaseModeUnknown,
    PermissionReleaseReason.planTerminalOnly =>
      l10n.sessionRequestReleasePlanTerminalOnly,
    PermissionReleaseReason.viewerNone => l10n.sessionRequestReleaseViewerNone,
    PermissionReleaseReason.killSwitch => l10n.sessionRequestReleaseKillSwitch,
    PermissionReleaseReason.band => l10n.sessionRequestReleaseBand,
    PermissionReleaseReason.expired => l10n.sessionRequestReleaseExpired,
    PermissionReleaseReason.unknown || null => null,
  };
}

/// The mode line under an approval card, or null when there is nothing to name.
///
/// The tool's own word goes in unedited: a translated guess about which mode
/// the
/// user's terminal is in is worse than vendor jargon they can check against the
/// prompt
/// in front of them. A mode this client has not met decodes to `unknown`, and
/// `unknown` is not a mode anybody chose, so it names nothing here.
String? _permissionModeNote(AppLocalizations l10n, AgentMessage message) {
  final mode = message.permissionRequestMode;
  if (mode == null || mode == PermissionModeName.unknown) return null;
  return l10n.sessionRequestInMode(mode.wireValue);
}

Widget _permissionRequestMessageRenderer(
  BuildContext context,
  AgentMessage message, {
  Widget? action,
  bool settled = false,
  String? outcome,
}) {
  final l10n = AppLocalizations.of(context);
  // A released prompt is not a request this app can answer. The broker let it
  // fall
  // back to the terminal, so the card says where the prompt went and which rule
  // sent
  // it there, and it grows no buttons — an actionable card for a decision that
  // is
  // already closed invites a tap that cannot land.
  final releaseSummary = message.requestIsReadOnly
      ? _permissionReleaseSummary(l10n, message)
      : null;
  final released = releaseSummary != null;
  final preview = released ? null : message.permissionRequestInputPreview;
  final icon = released ? Icons.gpp_maybe_outlined : Icons.gpp_good_outlined;
  final title = released
      ? l10n.sessionRequestLeftToTerminal
      : l10n.sessionRequestPermissionTitle;
  final summary = released
      ? releaseSummary
      : preview ??
            message.permissionRequestTitle ??
            l10n.sessionRequestPermissionFallback;
  final card = _TranscriptBoxMessage(
    icon: icon,
    // The title outlives the prompt: the card stays in the transcript once the
    // terminal has settled it, so it says where the approval went, not that
    // anybody is still waiting on it.
    title: title,
    // What is being approved comes first. A card that names the tool and
    // nothing else asks for agreement to a command the user cannot see, so the
    // broker sends the command, path or URL and the card leads with it. The
    // session title is the fallback for a broker that had nothing to name.
    summary: summary,
    payloadRows: _collectPayloadRows(
      message: message,
      preferredKeys: const [
        'title',
        'permission',
        'reason',
        'tool',
        'operation',
        'target',
      ],
    ),
    // Only when the request really is read-only. The hint renders as
    // "… (read-only)", so passing it unconditionally labelled an answerable
    // request read-only directly above its own working Reject/Allow buttons —
    // the transcript called the decision somebody else's while the card below
    // was taking it. An actionable request needs no hint: its own action card
    // already states whether it is pending, sent, or settled.
    note: _permissionModeNote(l10n, message),
    // A released card's title already says the terminal has it. "Awaiting
    // permission response" beside it was a third account of the same prompt,
    // and the one that stayed wrong after the terminal settled it.
    readOnlyHint: message.requestIsReadOnly && !released && !settled
        ? l10n.sessionRequestAwaitingPermission
        : null,
    payloadAsChips: true,
    // The preview names the call; "Show details" holds all of it: the rest of
    // a long command, an edit's old and new text, a file's body. A detail that
    // only repeats the preview (an older broker's copy of it, for clients that
    // predate the preview) is left out rather than offered again. A released
    // card leads with its reason instead, and keeps every detail.
    detailContent: _PermissionRequestDetail(
      detail: _detailBeyondPreview(message.permissionRequestDetail, preview),
      action: action,
    ),
  );
  return _RequestRow(
    settled: settled,
    icon: icon,
    // How it ended, over what was asked. One left to the terminal closed
    // there, which says nothing about what was decided.
    title: released ? title : outcome ?? title,
    detail: summary,
    card: card,
  );
}

/// The card's detail, or null when it says nothing the preview does not.
///
/// A copy of the preview is one line ending with the preview's value: the
/// broker's copy for older clients is `Tool: value`, and the call's full input
/// is exactly `key: value` when the call has one short field. Anything longer,
/// or on more than one line, is more of the call, and the card offers it.
String? _detailBeyondPreview(String? detail, String? preview) {
  final text = detail?.trim();
  if (text == null || text.isEmpty) return null;
  final shown = preview?.trim();
  if (shown == null || shown.isEmpty) return text;
  if (text.contains('\n')) return text;
  final colon = shown.indexOf(': ');
  final value = colon > 0 ? shown.substring(colon + 2) : shown;
  return text == shown || text.endsWith(': $value') ? null : text;
}

Widget _permissionResolvedMessageRenderer(
  BuildContext context,
  AgentMessage message,
) {
  final l10n = AppLocalizations.of(context);
  final resolutionSummary = switch (message.permissionResolutionDecision) {
    PermissionResolutionDecision.approve => l10n.permissionApproved,
    PermissionResolutionDecision.approveSession =>
      l10n.permissionApprovedSession,
    PermissionResolutionDecision.approveRule =>
      l10n.sessionRequestOutcomeApprovedRule,
    PermissionResolutionDecision.reject => l10n.permissionRejected,
    PermissionResolutionDecision.external => l10n.sessionRequestResolved,
    PermissionResolutionDecision.unknown || null => null,
  };
  return _recordRow(
    icon: Icons.gpp_maybe_outlined,
    title: l10n.permissionResolved,
    summary:
        resolutionSummary ??
        _firstPayloadValue(
          message: message,
          preferredKeys: const ['result', 'status'],
        ) ??
        l10n.permissionResponseApplied,
    fields: _collectPayloadRows(
      message: message,
      preferredKeys: const [
        'requestId',
        'decision',
        'permission',
        'result',
        'status',
        'granted',
      ],
    ),
  );
}

Widget _questionRequestMessageRenderer(
  BuildContext context,
  AgentMessage message, {
  Widget? action,
  bool settled = false,
  String? outcome,
}) {
  final l10n = AppLocalizations.of(context);
  final questions = message.questionRequestQuestions;
  final requestId = message.raw['requestId'];
  final historicalCodexQuestion =
      requestId is String &&
      requestId.startsWith('codex:aq:') &&
      message.raw['blocking'] == false &&
      !message.questionRequestAnswerInTerminal;
  final card = _TranscriptBoxMessage(
    icon: Icons.quiz_outlined,
    title: questions.length > 1
        ? l10n.sessionRequestQuestionsTitle
        : l10n.sessionRequestQuestionTitle,
    // Structured actions render each question next to its own input. Only the
    // legacy free-text request needs a separate summary above the controls.
    summary: questions.isNotEmpty && action != null
        ? null
        : questions.isNotEmpty
        ? questions.first.question
        : l10n.sessionRequestQuestionFallback,
    payloadRows: _collectPayloadRows(
      message: message,
      preferredKeys: const ['question', 'prompt', 'message', 'context'],
    ),
    // Only while somebody still owes the answer. A settled question is drawn
    // read-only too, and "Awaiting answer" above "Settled in your terminal or
    // another app." gave one card two accounts of the same question.
    // Historical async questions have no verified pending state. Their action
    // area explains follow-ups without claiming somebody still owes an answer.
    readOnlyHint:
        message.requestIsReadOnly && !settled && !historicalCodexQuestion
        ? l10n.sessionRequestAwaitingAnswer
        : null,
    payloadAsChips: true,
    detailContent: action,
  );
  return _RequestRow(
    settled: settled,
    icon: Icons.quiz_outlined,
    title: questions.isEmpty
        ? l10n.sessionRequestQuestionTitle
        : questions.first.question,
    detail: outcome,
    card: card,
  );
}

Widget _questionResolvedMessageRenderer(
  BuildContext context,
  AgentMessage message,
) {
  final l10n = AppLocalizations.of(context);
  return _recordRow(
    icon: Icons.mark_chat_read_outlined,
    title: l10n.questionResolved,
    summary:
        _firstPayloadValue(
          message: message,
          preferredKeys: const ['answer', 'status'],
        ) ??
        l10n.questionResolvedSummary,
    fields: _collectPayloadRows(
      message: message,
      preferredKeys: const ['answer', 'status', 'reason'],
    ),
  );
}

Widget _terminalOutputMessageRenderer(
  BuildContext context,
  AgentMessage message,
) {
  final l10n = AppLocalizations.of(context);
  final command = _firstPayloadValue(
    message: message,
    preferredKeys: const ['command'],
  );
  final output = _stringifyPayloadValue(
    _firstPayloadValueRaw(message: message),
  );
  return _recordRow(
    icon: Icons.terminal_outlined,
    title: l10n.terminalOutput,
    summary: command ?? l10n.terminalOutputSummary,
    fields: _collectPayloadRows(
      message: message,
      preferredKeys: const ['exitCode'],
    ),
    content: output.isEmpty
        ? null
        : _MonospaceDetailSection(
            sourceId: message.id ?? message.seq?.toString() ?? 'unknown',
            text: output,
          ),
  );
}

Widget _noticeMessageRenderer(BuildContext context, AgentMessage message) {
  final l10n = AppLocalizations.of(context);
  final raw =
      _firstPayloadValue(
        message: message,
        preferredKeys: const ['message', 'notice', 'text'],
      ) ??
      l10n.sessionTranscriptNotice;
  final isInterruption =
      message.transcriptNoticeSemanticKind ==
      TranscriptNoticeSemanticKind.interruption;
  final isContinuation =
      message.transcriptNoticeSemanticKind ==
      TranscriptNoticeSemanticKind.continuation;
  final text =
      message.transcriptInterruptionReason ==
          TranscriptInterruptionReason.automaticApprovalDeniedRepeatedly
      ? l10n.sessionTranscriptInterruptedAutomaticApproval
      : isInterruption
      ? l10n.sessionTranscriptInterrupted
      : raw;
  return _TranscriptRow(
    key: Key(
      isInterruption
          ? 'session-transcript-interruption-inline'
          : isContinuation
          ? 'session-transcript-continuation-inline'
          : 'session-transcript-notice-inline',
    ),
    icon: isInterruption
        ? Icons.stop_circle_outlined
        : isContinuation
        ? Icons.notifications_outlined
        : Icons.info_outline,
    title: text,
    titleLines: null,
    tone: isInterruption ? _TranscriptRowTone.error : _TranscriptRowTone.quiet,
  );
}

Widget _metadataUpdateMessageRenderer(
  BuildContext context,
  AgentMessage message,
) {
  final l10n = AppLocalizations.of(context);
  final key = _firstPayloadValue(
    message: message,
    preferredKeys: const ['key'],
  );
  final value = _firstPayloadValue(
    message: message,
    preferredKeys: const ['value'],
  );
  return _recordRow(
    icon: Icons.badge_outlined,
    title: l10n.metadataUpdate,
    summary: switch ((key, value)) {
      (final key?, final value?) => l10n.metadataUpdatedKeyValue(key, value),
      (final key?, null) => l10n.metadataUpdatedKey(key),
      _ => l10n.metadataUpdated,
    },
    fields: _collectPayloadRows(
      message: message,
      preferredKeys: const ['key', 'value', 'source', 'updatedAt'],
      maxRows: 8,
    ),
  );
}

Widget _tokenCountMessageRenderer(BuildContext context, AgentMessage message) {
  final l10n = AppLocalizations.of(context);
  return _TranscriptRow(
    key: const Key('transcript-token-count-line'),
    icon: Icons.numbers_outlined,
    tone: _TranscriptRowTone.quiet,
    title: _formatTokenSummary(l10n, message.raw) ?? l10n.tokenUsageUpdated,
  );
}

Widget _runSummaryMessageRenderer(BuildContext context, AgentMessage message) {
  final l10n = AppLocalizations.of(context);
  return _recordRow(
    icon: Icons.summarize,
    title: l10n.runSummary,
    summary: _formatRunSummary(l10n, message.raw),
    fields: _collectPayloadRows(
      message: message,
      preferredKeys: const [
        'status',
        'turnId',
        'totalRuntimeMs',
        'agentRuntimeMs',
        'executionRuntimeMs',
        'tokens',
        'source',
      ],
      maxRows: 10,
    ),
  );
}

Widget _userMessageRenderer(BuildContext context, AgentMessage message) {
  final l10n = AppLocalizations.of(context);
  return _TranscriptBubble(
    icon: Icons.person_outline,
    title: l10n.userMessage,
    summary:
        _firstPayloadValue(
          message: message,
          preferredKeys: const ['content', 'text', 'message'],
        ) ??
        l10n.userMessageSummary,
    payloadRows: _collectPayloadRows(
      message: message,
      preferredKeys: const ['content', 'text', 'message'],
      maxRows: 4,
    ),
    isUserMessage: true,
    isQueued: message.userMessageQueued,
  );
}

Widget _eventMessageRenderer(BuildContext context, AgentMessage message) {
  // Context material gets a presentation of its own: quiet, collapsed, and
  // labelled for a human. Every other event keeps the generic card below, so an
  // unknown or future event still renders honestly rather than disappearing.
  //
  // Steering is checked before generic events because it carries the user's
  // words through an unusual route. Its dedicated row shows that the message
  // reached the agent without claiming it was typed at that terminal.
  if (message.peerMessage != null) return _PeerMessageRow(message: message);
  if (message.steeringMessage != null) {
    return _SteeringRow(message: message);
  }
  if (message.contextInjection != null) {
    return _ContextInjectionRow(message: message);
  }
  final l10n = AppLocalizations.of(context);
  return _recordRow(
    icon: Icons.event_note_outlined,
    title: l10n.event,
    summary:
        _firstPayloadValue(
          message: message,
          preferredKeys: const ['status', 'name', 'event'],
        ) ??
        l10n.sessionEvent,
    fields: _collectPayloadRows(
      message: message,
      preferredKeys: const ['status', 'name', 'event', 'message'],
    ),
  );
}

Widget _goalStateMessageRenderer(BuildContext context, AgentMessage message) {
  final l10n = AppLocalizations.of(context);
  return _recordRow(
    icon: Icons.track_changes_outlined,
    title: l10n.goalState,
    summary: _formatGoalState(l10n, message.raw),
    fields: _collectPayloadRows(
      message: message,
      preferredKeys: const [
        'title',
        'status',
        'detail',
        'elapsedMs',
        'startedAt',
        'key',
      ],
    ),
  );
}

Widget _taskListMessageRenderer(BuildContext context, AgentMessage message) {
  final l10n = AppLocalizations.of(context);
  final items = _taskItems(message.raw['items']);
  return _recordRow(
    icon: Icons.list_alt_outlined,
    title: l10n.taskListState,
    summary: _formatTaskListSummary(l10n, message.raw, items),
    fields: _collectPayloadRows(
      message: message,
      preferredKeys: const ['title', 'status', 'source', 'updatedAt', 'key'],
      maxRows: 8,
    ),
    content: items.isEmpty
        ? null
        : _TaskListDetailSection(
            items: items,
          ),
  );
}

Widget _agentActivityMessageRenderer(
  BuildContext context,
  AgentMessage message,
) {
  final l10n = AppLocalizations.of(context);
  final children = _activityChildren(message.raw['children']);
  return _recordRow(
    icon: Icons.psychology,
    title: l10n.agentActivity,
    summary: _formatAgentActivity(l10n, message.raw),
    fields: _collectPayloadRows(
      message: message,
      preferredKeys: const [
        'kind',
        'title',
        'subtitle',
        'status',
        'elapsedMs',
        'agentsDone',
        'agentsTotal',
        'toolCalls',
        'tokens',
      ],
      maxRows: 10,
    ),
    content: children.isEmpty
        ? null
        : _ActivityChildrenSection(children: children),
  );
}

Widget _historyResetMessageRenderer(
  BuildContext context,
  AgentMessage message,
) {
  final l10n = AppLocalizations.of(context);
  final raw = _firstPayloadValue(
    message: message,
    preferredKeys: const ['notice', 'reason'],
  );
  final compacted =
      message.historyResetSemanticKind == HistoryResetSemanticKind.compaction;
  return _TranscriptRow(
    key: const Key('session-transcript-history-reset-inline'),
    icon: compacted ? Icons.compress : Icons.history,
    title: compacted
        ? l10n.sessionTranscriptCompactionComplete
        : raw ?? l10n.sessionTranscriptHistoryReloaded,
    titleLines: null,
    tone: _TranscriptRowTone.quiet,
  );
}

/// An error in its own words. What else the broker knows about it, and the rest
/// of a long message, open on demand.
Widget _errorMessageRenderer(BuildContext context, AgentMessage message) {
  final l10n = AppLocalizations.of(context);
  final text = _firstPayloadValue(
    message: message,
    preferredKeys: const ['message', 'details'],
  )?.trim();
  final title = _rowPreview(text);
  final fields = visibleTranscriptPayloadRows(
    summary: text ?? '',
    rows: _collectPayloadRows(
      message: message,
      preferredKeys: const ['code', 'details', 'stack'],
      maxRows: 10,
    ),
  );
  final hasMore = title != null && (text != title || title.length > 200);
  return _DisclosureRow(
    icon: Icons.error_outline,
    iconLabel: title == null ? null : l10n.errorEvent,
    title: title ?? l10n.errorEvent,
    titleLines: 4,
    detail: title == null && fields.isEmpty ? l10n.errorEventNoDetail : null,
    tone: _TranscriptRowTone.error,
    tapKey: const Key('transcript-error-toggle'),
    body: !hasMore && fields.isEmpty
        ? null
        : (context) => Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (hasMore) ...[
                _MarkdownBody(source: text!),
                if (fields.isNotEmpty) const SizedBox(height: 8),
              ],
              for (final field in fields) _TranscriptDetailRow(row: field),
              const _RowFacts(),
            ],
          ),
  );
}

Widget _unknownMessageRenderer(BuildContext context, AgentMessage message) {
  final l10n = AppLocalizations.of(context);
  return _recordRow(
    icon: Icons.help_outline,
    title: l10n.unsupportedMessageType,
    summary:
        _firstPayloadValue(
          message: message,
          preferredKeys: const ['payload'],
        ) ??
        l10n.noSummaryAvailable,
    fields: _collectPayloadRows(
      message: message,
      preferredKeys: const ['payload', 'message', 'details'],
      maxRows: 10,
    ),
  );
}

String? _firstPayloadValue({
  required AgentMessage message,
  required List<String> preferredKeys,
}) {
  for (final key in preferredKeys) {
    final value = message.raw[key];
    if (value == null) {
      continue;
    }
    return _stringifyPayloadValue(value);
  }
  return null;
}

Object? _firstPayloadValueRaw({
  required AgentMessage message,
}) {
  const orderedKeys = ['output', 'text', 'stdout', 'stderr'];
  for (final key in orderedKeys) {
    final value = message.raw[key];
    if (value != null) {
      return value;
    }
  }
  return null;
}
