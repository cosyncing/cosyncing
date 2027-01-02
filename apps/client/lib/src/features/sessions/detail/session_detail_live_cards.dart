part of 'session_detail_page.dart';

/// The color that says how something is going.
Color _liveStatePhaseColor(AppTokens tokens, _LiveStatePhase phase) =>
    switch (phase) {
      _LiveStatePhase.needsInput => tokens.statusNeedsInput,
      _LiveStatePhase.running => tokens.statusWorking,
      _LiveStatePhase.failed => tokens.statusError,
      _LiveStatePhase.paused || _LiveStatePhase.done => tokens.statusIdle,
    };

/// One card with its own dismiss beside it, or a pull to the side. What needs
/// an answer cannot be dismissed.
class _DismissibleLiveStateRow extends StatelessWidget {
  const _DismissibleLiveStateRow({
    required this.item,
    required this.onDismiss,
    required this.child,
    super.key,
  });

  final _LiveStateItem item;
  final VoidCallback? onDismiss;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final row = Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Expanded(child: child),
        if (onDismiss != null)
          IconButton(
            key: ValueKey('session-live-state-dismiss-${item.id}'),
            tooltip: AppLocalizations.of(context).dismiss,
            onPressed: onDismiss,
            style: IconButton.styleFrom(
              // As high as the smallest row, so that it stands in its middle.
              fixedSize: usesTouchSizes(context)
                  ? const Size(40, 48)
                  : const Size(32, 40),
              minimumSize: Size.zero,
              padding: EdgeInsets.zero,
              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            ),
            icon: StrokeIcon(
              StrokeGlyph.close,
              size: 15,
              color: context.tokens.textTertiary,
            ),
          ),
      ],
    );
    if (onDismiss == null) return row;
    return Dismissible(
      key: ValueKey('session-live-state-swipe-${item.id}'),
      direction: DismissDirection.startToEnd,
      confirmDismiss: (_) async {
        onDismiss!();
        return false;
      },
      child: row,
    );
  }
}

class _CommandProgressCard extends StatefulWidget {
  const _CommandProgressCard({required this.progress, super.key});

  final SessionCommandProgress progress;

  @override
  State<_CommandProgressCard> createState() => _CommandProgressCardState();
}

class _CommandProgressCardState extends State<_CommandProgressCard> {
  Timer? _ticker;
  bool _tickerEnabled = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final enabled = TickerMode.valuesOf(context).enabled;
    if (_tickerEnabled == enabled) return;
    _tickerEnabled = enabled;
    _syncTicker();
  }

  void _syncTicker() {
    _ticker?.cancel();
    _ticker = _tickerEnabled
        ? Timer.periodic(const Duration(seconds: 1), (_) {
            if (mounted) setState(() {});
          })
        : null;
  }

  @override
  void dispose() {
    _ticker?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final elapsed =
        DateTime.now().millisecondsSinceEpoch - widget.progress.startedAt;
    return Container(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(tokens.radiusMd),
      ),
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                Icons.compress_rounded,
                size: 18,
                color: tokens.statusWorking,
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  l10n.runningCommand(widget.progress.name),
                  style: Theme.of(context).textTheme.titleSmall,
                ),
              ),
              Text(
                _formatElapsedMilliseconds(elapsed),
                key: const Key('session-command-progress-elapsed'),
                style: Theme.of(context).textTheme.labelMedium?.copyWith(
                  color: tokens.textSecondary,
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          const LinearProgressIndicator(
            key: Key('session-command-progress-indicator'),
          ),
          if (widget.progress.name == 'compact') ...[
            const SizedBox(height: 8),
            Text(
              l10n.compactionProgress,
              style: Theme.of(context).textTheme.bodySmall?.copyWith(
                color: tokens.textSecondary,
              ),
            ),
          ],
        ],
      ),
    );
  }
}

/// One agent or command: what it does, its figures and for how long. A tap
/// shows its steps or its output, the arrow opens an agent's own session.
class _AgentActivityCard extends ConsumerStatefulWidget {
  const _AgentActivityCard({
    required this.activity,
    required this.sessionKey,
    required this.inset,
    required this.openAtFirst,
    super.key,
  });

  final AgentActivitySnapshot activity;

  /// The session that started it.
  final SessionDetailKey sessionKey;
  final double inset;
  final bool openAtFirst;

  @override
  ConsumerState<_AgentActivityCard> createState() => _AgentActivityCardState();
}

class _AgentActivityCardState extends ConsumerState<_AgentActivityCard> {
  Timer? _ticker;
  late int _startedAtMs;
  late bool _open = widget.openAtFirst;
  bool _tickerEnabled = false;

  @override
  void initState() {
    super.initState();
    _syncStart();
    _startTicker();
  }

  @override
  void didUpdateWidget(covariant _AgentActivityCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.activity.key != widget.activity.key ||
        oldWidget.activity.startedAtMs != widget.activity.startedAtMs) {
      _syncStart();
    }
    if (oldWidget.activity.status != widget.activity.status) _startTicker();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final enabled = TickerMode.valuesOf(context).enabled;
    if (_tickerEnabled == enabled) return;
    _tickerEnabled = enabled;
    _startTicker();
  }

  void _syncStart() {
    _startedAtMs =
        widget.activity.startedAtMs ??
        DateTime.now().millisecondsSinceEpoch -
            (widget.activity.elapsedMs ?? 0);
  }

  void _startTicker() {
    _ticker?.cancel();
    // Only a running card has an elapsed that moves. Ticking a finished one
    // rebuilt it every second AND, with the wall-clock floor below, made its
    // duration climb past the figure the adapter actually measured.
    _ticker =
        _tickerEnabled && widget.activity.status == AgentActivityStatus.running
        ? Timer.periodic(const Duration(seconds: 1), (_) {
            if (mounted) setState(() {});
          })
        : null;
  }

  @override
  void dispose() {
    _ticker?.cancel();
    super.dispose();
  }

  /// How long it took, or takes.
  ///
  /// A running card floors elapsed at the wall clock, because a quiet agent
  /// reports nothing for minutes. A finished one shows exactly what was
  /// measured, and nothing when nothing was: [_startedAtMs] may be a guess
  /// from the first time it was drawn.
  String? get _elapsed {
    final measured = widget.activity.elapsedMs;
    if (widget.activity.status != AgentActivityStatus.running) {
      return measured == null ? null : _formatElapsedMilliseconds(measured);
    }
    final wallClock = DateTime.now().millisecondsSinceEpoch - _startedAtMs;
    return _formatElapsedMilliseconds(math.max(wallClock, measured ?? 0));
  }

  /// The session of this agent. Not every agent names its session and its
  /// work here alike, so the same title counts as well.
  SessionInfo? get _session {
    if (widget.activity.kind == AgentActivityKind.command) return null;
    final key = widget.sessionKey;
    final roster = ref.watch(sessionListControllerProvider);
    if (roster.source !=
        RosterSource.of(ref.watch(activeBrokerProfileProvider))) {
      return null;
    }
    final parent = roster.sessions
        .where(
          (session) => session.tool == key.tool && session.id == key.sessionId,
        )
        .firstOrNull;
    if (parent == null) return null;
    final lineage = SessionRosterLineage.of(roster.sessions);
    final children = [
      for (final child in lineage.childKeysOf(
        sessionCompositeRosterKey(parent),
      ))
        ?lineage.sessionForKey(child),
    ];
    return children
            .where(
              (session) =>
                  widget.activity.key ==
                  'agent:${session.nativeId ?? session.id}',
            )
            .firstOrNull ??
        children
            .where((session) => session.title == widget.activity.title)
            .firstOrNull;
  }

  void _openSession(SessionInfo session) {
    final router = GoRouter.of(context);
    final open = ref.read(openSessionsControllerProvider.notifier);
    if (ModalRoute.of(context) is PopupRoute) Navigator.pop(context);
    open.open(SessionRef.fromSession(session));
    router.go(
      sessionDetailLocation(tool: session.tool, sessionId: session.id),
    );
  }

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final theme = Theme.of(context);
    final l10n = AppLocalizations.of(context);
    final activity = widget.activity;
    final running = activity.status == AgentActivityStatus.running;
    final failed = activity.status == AgentActivityStatus.error;
    final isCommand = activity.kind == AgentActivityKind.command;
    final endedAt = activity.endedAtMs;
    final tokenFigure = activity.tokens?.input ?? activity.tokens?.output;
    final facts = [
      if (!isCommand) ?activity.subtitle,
      // A lone agent's "1/1 agents" says nothing its own state does not.
      if (activity.agentsDone != null && (activity.agentsTotal ?? 0) > 1)
        l10n.agentsProgress(activity.agentsDone!, activity.agentsTotal!),
      if (activity.toolCalls case final calls?) l10n.toolsCount(calls),
      if (tokenFigure != null) l10n.tokensCount(formatTokenCount(tokenFigure)),
      if (activity.exitCode case final code?) l10n.exitCode(code),
    ].join(' · ');
    final quiet = theme.textTheme.bodySmall?.copyWith(
      color: tokens.textSecondary,
      fontFeatures: const [FontFeature.tabularFigures()],
    );
    final color = running
        ? tokens.statusWorking
        : failed
        ? tokens.statusError
        : tokens.textSecondary;
    // A command always opens: that it has written nothing is a fact about it.
    // Anything else opens only when there is something to see.
    final expandable =
        isCommand || activity.children.isNotEmpty || activity.output != null;
    final open = _open && expandable;
    final session = _session;
    final summary = Padding(
      padding: EdgeInsets.symmetric(horizontal: widget.inset, vertical: 6),
      child: Row(
        children: [
          StrokeIcon(
            isCommand ? StrokeGlyph.terminal : StrokeGlyph.agent,
            color: color,
            semanticLabel: switch (activity.kind) {
              AgentActivityKind.workflow => l10n.backgroundWorkflow,
              AgentActivityKind.subagent => l10n.backgroundAgent,
              AgentActivityKind.command => l10n.backgroundCommand,
              AgentActivityKind.unknown => l10n.backgroundActivity,
            },
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  activity.title,
                  maxLines: open ? 12 : 2,
                  overflow: TextOverflow.ellipsis,
                  style: theme.textTheme.bodyMedium,
                ),
                if (facts.isNotEmpty)
                  Text(
                    facts,
                    key: const Key('session-agent-activity-facts'),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: quiet,
                  ),
              ],
            ),
          ),
          const SizedBox(width: 10),
          ConstrainedBox(
            // Large text wraps here before it crowds out the name.
            constraints: BoxConstraints(
              maxWidth: MediaQuery.sizeOf(context).width * 0.4,
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.end,
              children: [
                if (!running)
                  Tooltip(
                    message: endedAt == null
                        ? ''
                        : _formatPeriod(context, activity.startedAtMs, endedAt),
                    excludeFromSemantics: true,
                    child: Text(
                      [
                        if (failed) l10n.failed else l10n.done,
                        if (endedAt != null) _formatTurnClock(context, endedAt),
                      ].join(' · '),
                      key: const Key('session-agent-activity-outcome'),
                      textAlign: TextAlign.end,
                      style: quiet?.copyWith(color: failed ? color : null),
                    ),
                  ),
                if (_elapsed case final elapsed?)
                  Text(
                    elapsed,
                    key: const Key('session-agent-activity-elapsed'),
                    style: quiet,
                  ),
              ],
            ),
          ),
          if (expandable) ...[
            const SizedBox(width: 6),
            StrokeIcon(
              StrokeGlyph.chevronDown,
              size: 16,
              quarterTurns: open ? 2 : 0,
              color: tokens.textTertiary,
            ),
          ],
        ],
      ),
    );
    return Material(
      type: MaterialType.transparency,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          ConstrainedBox(
            constraints: BoxConstraints(
              minHeight: usesTouchSizes(context) ? 48 : 40,
            ),
            child: Row(
              children: [
                Expanded(
                  child: !expandable
                      ? MergeSemantics(child: summary)
                      : MergeSemantics(
                          child: Semantics(
                            button: true,
                            expanded: open,
                            child: InkWell(
                              key: const Key('session-agent-activity-toggle'),
                              borderRadius: BorderRadius.circular(
                                tokens.radiusMd,
                              ),
                              onTap: () => setState(() => _open = !open),
                              child: summary,
                            ),
                          ),
                        ),
                ),
                if (session != null)
                  IconButton(
                    key: const Key('session-agent-activity-open'),
                    tooltip: l10n.openSession,
                    onPressed: () => _openSession(session),
                    style: IconButton.styleFrom(
                      fixedSize: Size.square(usesTouchSizes(context) ? 40 : 32),
                      minimumSize: Size.zero,
                      padding: EdgeInsets.zero,
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                    ),
                    icon: StrokeIcon(
                      StrokeGlyph.open,
                      size: 17,
                      color: tokens.textSecondary,
                    ),
                  ),
              ],
            ),
          ),
          if (open)
            Padding(
              padding: EdgeInsetsDirectional.fromSTEB(
                widget.inset + 30,
                0,
                widget.inset,
                10,
              ),
              child: _body(context, quiet),
            ),
        ],
      ),
    );
  }

  Widget _body(BuildContext context, TextStyle? quiet) {
    final l10n = AppLocalizations.of(context);
    final tokens = context.tokens;
    final activity = widget.activity;
    final isCommand = activity.kind == AgentActivityKind.command;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 6,
      children: [
        if (isCommand)
          if (activity.subtitle case final command?)
            SelectableText(
              '\$ $command',
              key: const Key('session-agent-activity-command'),
              style: TextStyle(
                fontFamily: kMonoFontFamily,
                fontSize: 12.5,
                height: 1.4,
                color: tokens.textSecondary,
              ),
            ),
        for (final child in activity.children)
          Row(
            children: [
              StrokeIcon(
                switch (child.status) {
                  'done' => StrokeGlyph.done,
                  'error' => StrokeGlyph.failed,
                  _ => StrokeGlyph.waiting,
                },
                size: 15,
                color: switch (child.status) {
                  'error' => tokens.statusError,
                  'running' || 'active' => tokens.statusWorking,
                  _ => tokens.textTertiary,
                },
                semanticLabel: _activityChildStatus(l10n, child.status),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  child.title,
                  style: Theme.of(context).textTheme.bodyMedium,
                ),
              ),
              if (child.elapsedMs case final elapsed?) ...[
                const SizedBox(width: 10),
                Text(_formatElapsedMilliseconds(elapsed), style: quiet),
              ],
            ],
          ),
        if (activity.output case final output?)
          CommandOutputBlock(
            key: const Key('session-agent-activity-output'),
            text: output.text,
            truncated: output.truncated,
            truncationLabel: l10n.outputEarlierLinesDropped,
          )
        // Nothing yet is not the same as nothing at all.
        else if (isCommand)
          Text(
            activity.status == AgentActivityStatus.running
                ? l10n.commandNoOutputYet
                : l10n.commandNoOutput,
            style: quiet,
          ),
      ],
    );
  }
}

class _GoalStateCard extends StatefulWidget {
  const _GoalStateCard({
    required this.goal,
    required this.command,
    required this.controller,
    required this.isConnected,
    required this.canPrompt,
    super.key,
  });

  final GoalStateSnapshot goal;
  final SlashCommand? command;
  final SessionDetailController controller;
  final bool isConnected;
  final bool canPrompt;

  @override
  State<_GoalStateCard> createState() => _GoalStateCardState();
}

String _activityChildStatus(
  AppLocalizations l10n,
  String status,
) => switch (status) {
  'done' => l10n.done,
  'error' => l10n.failed,
  'running' || 'active' => l10n.running,
  _ => l10n.pending,
};

class _GoalStateCardState extends State<_GoalStateCard> {
  Timer? _ticker;
  bool _isSending = false;
  bool _tickerEnabled = false;

  @override
  void initState() {
    super.initState();
    _syncTicker();
  }

  @override
  void didUpdateWidget(covariant _GoalStateCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.goal.status != widget.goal.status ||
        oldWidget.goal.startedAt != widget.goal.startedAt) {
      _syncTicker();
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final enabled = TickerMode.valuesOf(context).enabled;
    if (_tickerEnabled == enabled) return;
    _tickerEnabled = enabled;
    _syncTicker();
  }

  @override
  void dispose() {
    _ticker?.cancel();
    super.dispose();
  }

  void _syncTicker() {
    _ticker?.cancel();
    _ticker = null;
    if (_tickerEnabled &&
        widget.goal.status == GoalStateStatus.active &&
        widget.goal.startedAt != null) {
      _ticker = Timer.periodic(const Duration(seconds: 1), (_) {
        if (mounted) setState(() {});
      });
    }
  }

  bool get _canAct =>
      !_isSending &&
      widget.isConnected &&
      widget.canPrompt &&
      widget.command != null;

  Future<void> _dispatch(String arguments) async {
    if (!_canAct) return;
    setState(() => _isSending = true);
    await widget.controller.sendActionCommand(
      widget.command!.name,
      args: {'args': arguments},
    );
    if (mounted) setState(() => _isSending = false);
  }

  Future<void> _edit() async {
    if (!_canAct) return;
    final l10n = AppLocalizations.of(context);
    final textController = TextEditingController(text: widget.goal.title);
    // A revised objective exists only in this dialog until it is dispatched.
    // The hold is unconditional — an open modal defers the handoff until it
    // closes, so emptying the field needs no readiness signal (N3b).
    final value = await WebHandoffParticipants.instance.holdOpen(
      () => showDialog<String>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(l10n.updateGoalObjective),
          content: TextField(
            key: const Key('session-goal-edit-field'),
            controller: textController,
            autofocus: true,
            maxLines: 4,
            decoration: InputDecoration(labelText: l10n.objective),
            onSubmitted: (value) => Navigator.of(context).pop(value),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(context).pop(),
              child: Text(l10n.cancel),
            ),
            FilledButton(
              key: const Key('session-goal-edit-save'),
              onPressed: () => Navigator.of(context).pop(textController.text),
              child: Text(l10n.save),
            ),
          ],
        ),
      ),
    );
    textController.dispose();
    final objective = value?.trim();
    if (objective == null || objective.isEmpty || !mounted) return;
    await _dispatch('set $objective');
  }

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final theme = Theme.of(context);
    final l10n = AppLocalizations.of(context);
    final status = widget.goal.status;
    final color = switch (status) {
      GoalStateStatus.active => tokens.statusWorking,
      GoalStateStatus.paused => tokens.statusIdle,
      GoalStateStatus.blocked => tokens.statusNeedsInput,
      _ => tokens.statusError,
    };
    final statusLabel = switch (status) {
      GoalStateStatus.active => l10n.goalPursuing,
      GoalStateStatus.paused => l10n.goalPaused,
      GoalStateStatus.blocked => l10n.goalBlocked,
      _ => l10n.goal,
    };
    final elapsed = _goalElapsed(widget.goal);
    final blockedReason = !widget.isConnected
        ? l10n.goalReconnectActions
        : !widget.canPrompt
        ? l10n.goalNeedsPromptControl
        : widget.command == null
        ? l10n.goalActionUnavailable
        : null;

    return Container(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(tokens.radiusMd),
      ),
      padding: EdgeInsets.zero,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Wrap(
            spacing: 8,
            runSpacing: 8,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              StatusPill(
                label: statusLabel,
                color: color,
                icon: Icons.track_changes_outlined,
              ),
              if (elapsed != null)
                Text(
                  elapsed,
                  key: const Key('session-goal-elapsed'),
                  style: theme.textTheme.labelMedium?.copyWith(
                    color: tokens.textSecondary,
                  ),
                ),
            ],
          ),
          const SizedBox(height: 8),
          SelectionArea(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  widget.goal.title ?? l10n.currentGoal,
                  style: theme.textTheme.titleSmall?.copyWith(
                    color: tokens.textPrimary,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                if (widget.goal.detail != null) ...[
                  const SizedBox(height: 4),
                  Text(
                    widget.goal.detail!,
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: tokens.textSecondary,
                    ),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(height: 12),
          Tooltip(
            message: blockedReason ?? '',
            child: Wrap(
              spacing: 8,
              runSpacing: 6,
              children: [
                OutlinedButton(
                  key: Key(
                    status == GoalStateStatus.active
                        ? 'session-goal-pause'
                        : 'session-goal-resume',
                  ),
                  onPressed: _canAct
                      ? () => _dispatch(
                          status == GoalStateStatus.active ? 'pause' : 'resume',
                        )
                      : null,
                  child: Text(
                    status == GoalStateStatus.active ? l10n.pause : l10n.resume,
                  ),
                ),
                OutlinedButton(
                  key: const Key('session-goal-edit'),
                  onPressed: _canAct ? _edit : null,
                  child: Text(l10n.edit),
                ),
                TextButton(
                  key: const Key('session-goal-clear'),
                  onPressed: _canAct ? () => _dispatch('clear') : null,
                  child: Text(l10n.clear),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _TaskListStateCard extends StatelessWidget {
  const _TaskListStateCard({
    required this.taskList,
    required this.controller,
    required this.isConnected,
    required this.canPrompt,
    super.key,
  });

  final TaskListStateSnapshot taskList;
  final SessionDetailController controller;
  final bool isConnected;
  final bool canPrompt;

  Future<void> _dispatch(PlanActionKind action, {String? text}) async {
    final semantic = taskList.semantic;
    if (semantic == null) return;
    await controller.sendPlanAction(
      PlanActionRequest(
        action: action,
        planKey: semantic.planKey,
        planRevision: semantic.revision,
        text: text,
      ),
    );
  }

  Future<void> _edit(BuildContext context) async {
    final l10n = AppLocalizations.of(context);
    final textController = TextEditingController();
    // Same as the goal editor: an unconditional hold for as long as the
    // dialog is open, released — and readiness announced — when it closes
    // however it closes (N3b).
    final text = await WebHandoffParticipants.instance.holdOpen(
      () => showDialog<String>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(l10n.revisePlan),
          content: TextField(
            key: const Key('session-plan-edit-text'),
            controller: textController,
            autofocus: true,
            minLines: 2,
            maxLines: 8,
            decoration: InputDecoration(
              hintText: l10n.revisePlanHint,
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(context).pop(),
              child: Text(l10n.cancel),
            ),
            FilledButton(
              key: const Key('session-plan-edit-submit'),
              onPressed: () {
                final value = textController.text.trim();
                if (value.isNotEmpty) Navigator.of(context).pop(value);
              },
              child: Text(l10n.sendRevision),
            ),
          ],
        ),
      ),
    );
    textController.dispose();
    if (text != null) await _dispatch(PlanActionKind.edit, text: text);
  }

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final done = taskList.items
        .where((item) => item.status == TaskItemStatus.done)
        .length;
    final running = taskList.items
        .where((item) => item.status == TaskItemStatus.inProgress)
        .length;
    final color = taskList.status == TaskListStateStatus.done
        ? tokens.statusIdle
        : tokens.statusWorking;
    final semantic = taskList.semantic;
    final canAct =
        semantic != null && !semantic.isTerminal && isConnected && canPrompt;
    final statusLabel = semantic == null
        ? taskList.status == TaskListStateStatus.done
              ? l10n.done
              : l10n.running
        : switch (semantic.state) {
            PlanSemanticState.proposed => l10n.proposed,
            PlanSemanticState.active => l10n.active,
            PlanSemanticState.completed => l10n.completed,
            PlanSemanticState.exited => l10n.exited,
            PlanSemanticState.unknown => l10n.plan,
          };

    return Material(
      type: MaterialType.transparency,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(tokens.radiusMd),
      ),
      clipBehavior: Clip.antiAlias,
      child: ExpansionTile(
        key: const Key('session-task-list-expansion'),
        tilePadding: EdgeInsets.zero,
        backgroundColor: tokens.surface.withValues(alpha: 0),
        collapsedBackgroundColor: tokens.surface.withValues(alpha: 0),
        shape: const Border(),
        collapsedShape: const Border(),
        initiallyExpanded: taskList.status == TaskListStateStatus.running,
        leading: Icon(Icons.checklist_rounded, color: color),
        // The region is explicit now that SelectableTapRegion no longer creates
        // one. It stays per-card rather than per-surface, like the sibling
        // cards above, because these panels sit outside the transcript and have
        // no shared region to join. Its recognizer still swallows the header's
        // own tap, so the toggle is still re-supplied below.
        title: SelectionArea(
          child: Builder(
            builder: (context) => SelectableTapRegion(
              onTap: () {
                final expansible = ExpansibleController.of(context);
                if (expansible.isExpanded) {
                  expansible.collapse();
                } else {
                  expansible.expand();
                }
              },
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    taskList.title ??
                        (semantic == null ? l10n.tasks : l10n.plan),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    running > 0
                        ? l10n.taskSummaryRunning(
                            taskList.items.length,
                            done,
                            running,
                          )
                        : l10n.taskSummary(taskList.items.length, done),
                    style: theme.textTheme.bodyMedium?.copyWith(
                      color: tokens.textSecondary,
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
        trailing: StatusPill(
          label: statusLabel,
          color: color,
        ),
        children: [
          for (var index = 0; index < taskList.items.length; index++)
            _TaskStateRow(item: taskList.items[index], index: index),
          if (taskList.items.isEmpty)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
              child: Align(
                alignment: Alignment.centerLeft,
                child: Text(l10n.noTasksReported),
              ),
            ),
          if (semantic != null &&
              (semantic.canApprove || semantic.canEdit || semantic.canExit))
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 4, 12, 12),
              child: Wrap(
                alignment: WrapAlignment.end,
                spacing: 8,
                runSpacing: 8,
                children: [
                  if (semantic.canApprove)
                    FilledButton(
                      key: const Key('session-plan-approve'),
                      onPressed: canAct
                          ? () => unawaited(_dispatch(PlanActionKind.approve))
                          : null,
                      child: Text(l10n.approve),
                    ),
                  if (semantic.canEdit)
                    OutlinedButton(
                      key: const Key('session-plan-edit'),
                      onPressed: canAct
                          ? () => unawaited(_edit(context))
                          : null,
                      child: Text(l10n.revise),
                    ),
                  if (semantic.canExit)
                    TextButton(
                      key: const Key('session-plan-exit'),
                      onPressed: canAct
                          ? () => unawaited(_dispatch(PlanActionKind.exit))
                          : null,
                      child: Text(l10n.exitPlan),
                    ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

class _TaskStateRow extends StatelessWidget {
  const _TaskStateRow({required this.item, required this.index});

  final TaskStateItem item;
  final int index;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final textTheme = Theme.of(context).textTheme;
    final (icon, color) = switch (item.status) {
      TaskItemStatus.open => (Icons.radio_button_unchecked, tokens.statusIdle),
      TaskItemStatus.inProgress => (
        Icons.pending_outlined,
        tokens.statusWorking,
      ),
      TaskItemStatus.done => (Icons.check_circle_outline, tokens.statusWorking),
      TaskItemStatus.cancelled => (Icons.cancel_outlined, tokens.statusIdle),
      TaskItemStatus.unknown => (Icons.help_outline, tokens.textTertiary),
    };
    // Expanded rows read at the transcript's own body scale. The request was a
    // taller panel, and height is a separate knob from type size: the extra
    // room comes from the surface's max height, not from headline text.
    return ListTile(
      key: Key('session-task-item-$index'),
      leading: Icon(icon, size: 20, color: color),
      title: SelectionArea(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(item.title, style: textTheme.bodyLarge),
            if (item.detail case final detail?) ...[
              const SizedBox(height: 4),
              Text(
                detail,
                style: textTheme.bodyMedium?.copyWith(
                  color: tokens.textSecondary,
                ),
              ),
            ],
          ],
        ),
      ),
      trailing: item.priority == null
          ? null
          : Text(
              item.priority!,
              style: textTheme.labelMedium?.copyWith(
                color: tokens.textSecondary,
              ),
            ),
    );
  }
}

String? _goalElapsed(GoalStateSnapshot goal) {
  var elapsed = goal.elapsedMs;
  if (goal.status == GoalStateStatus.active && goal.startedAt != null) {
    final wallClock = DateTime.now().millisecondsSinceEpoch - goal.startedAt!;
    if (wallClock >= 0 && (elapsed == null || wallClock > elapsed)) {
      elapsed = wallClock;
    }
  }
  if (elapsed == null) return null;
  final seconds = (elapsed / 1000).round();
  if (seconds < 60) return '${seconds}s';
  final minutes = seconds ~/ 60;
  if (seconds < 3600) return '${minutes}m ${seconds % 60}s';
  return '${minutes ~/ 60}h ${minutes % 60}m';
}

String _formatElapsedMilliseconds(int milliseconds) {
  final safeMilliseconds = milliseconds < 0 ? 0 : milliseconds;
  final seconds = safeMilliseconds ~/ 1000;
  if (seconds < 60) return '${seconds}s';
  final minutes = seconds ~/ 60;
  if (seconds < 3600) return '${minutes}m ${seconds % 60}s';
  return '${minutes ~/ 60}h ${minutes % 60}m';
}

/// Inline read-only reason shown above the composer when the app is connected
/// but the session's narrow gate (canPrompt) is closed — Observe, answer-only
/// sync, or unavailable (WP2).
