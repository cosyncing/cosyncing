part of 'session_list_pane.dart';

/// Compact live filters shared by the anchored panel and the phone sheet.
class _RosterFilterPanel extends StatefulWidget {
  const _RosterFilterPanel({
    required this.filters,
    required this.counts,
    required this.onChanged,
    required this.onClose,
  });
  final SessionRosterFilters filters;
  final SessionRosterCounts Function(SessionRosterFilters filters) counts;
  final ValueChanged<SessionRosterFilters> onChanged;
  final VoidCallback onClose;
  @override
  State<_RosterFilterPanel> createState() => _RosterFilterPanelState();
}

class _RosterFilterPanelState extends State<_RosterFilterPanel> {
  late SessionRosterFilters _filters = widget.filters;
  late final _days = TextEditingController(
    text: '${_filters.span == null ? _filters.customDays : 3}',
  );
  final _daysFocus = FocusNode();
  bool _invalid = false;

  @override
  void initState() {
    super.initState();
    _daysFocus.addListener(_commitOnBlur);
  }

  void _commitOnBlur() {
    if (!_daysFocus.hasFocus) _commitDays();
  }

  @override
  void dispose() {
    _daysFocus
      ..removeListener(_commitOnBlur)
      ..dispose();
    _days.dispose();
    super.dispose();
  }

  void _change(SessionRosterFilters filters) {
    setState(() => _filters = filters);
    widget.onChanged(filters);
  }

  /// The time choice in force, by the name of its window or span.
  String get _time => _filters.span?.kind.name ?? _filters.activity.name;

  void _chooseTime(String name) {
    _invalid = false;
    final span = switch (RosterSpanKind.values.asNameMap()[name]) {
      RosterSpanKind.lastHour => const RosterSpan.lastHour(),
      RosterSpanKind.yesterday => const RosterSpan.yesterday(),
      RosterSpanKind.dates => const RosterSpan.dates(),
      null => null,
    };
    _change(
      span == null
          ? _filters.copyWith(
              activity: SessionActivityWindow.values.byName(name),
              customDays: int.tryParse(_days.text.trim())?.clamp(1, 36500),
              clearSpan: true,
            )
          : _filters.copyWith(span: span),
    );
    if (name == SessionActivityWindow.custom.name) _daysFocus.requestFocus();
  }

  /// One end of the own dates: pick a day, or open the end again.
  Widget _day(String key, String label, {required bool from}) {
    final l10n = AppLocalizations.of(context);
    final tokens = context.tokens;
    final span = _filters.span!;
    final day = from ? span.from : span.to;
    void set(DateTime? day) => _change(
      _filters.copyWith(
        span: RosterSpan.dates(
          from: from ? day : span.from,
          to: from ? span.to : day,
        ),
      ),
    );
    return Row(
      children: [
        Expanded(
          child: TextButton(
            key: Key(key),
            style: TextButton.styleFrom(
              backgroundColor: tokens.surface2,
              foregroundColor: tokens.textPrimary,
              alignment: AlignmentDirectional.centerStart,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(tokens.radiusSm),
              ),
              minimumSize: const Size(0, 40),
              padding: const EdgeInsets.symmetric(horizontal: 8),
            ),
            onPressed: () async {
              final now = DateTime.now();
              final today = DateTime(now.year, now.month, now.day);
              final first = from ? DateTime(2020) : span.from ?? DateTime(2020);
              final last = from ? span.to ?? today : today;
              final picked = await showDatePicker(
                context: context,
                initialDate: day ?? last,
                firstDate: first,
                lastDate: last,
              );
              if (picked != null && mounted) set(picked);
            },
            child: Text.rich(
              TextSpan(
                children: [
                  TextSpan(
                    text: '$label  ',
                    style: TextStyle(color: tokens.textTertiary),
                  ),
                  TextSpan(
                    text: day == null
                        ? l10n.sessionRosterDateAny
                        : rosterDayLabel(context, day),
                  ),
                ],
              ),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: Theme.of(context).textTheme.bodySmall,
            ),
          ),
        ),
        if (day != null)
          _RosterBarButton(
            tooltip: l10n.clear,
            onPressed: () => set(null),
            child: StrokeIcon(
              StrokeGlyph.close,
              size: 14,
              color: tokens.textTertiary,
            ),
          ),
      ],
    );
  }

  /// Choices of which several may be on, each with its number of sessions.
  Widget _several<T>(
    String label,
    List<T> values, {
    required Set<T> chosen,
    required String Function(T) keyOf,
    required String Function(T) nameOf,
    required Widget Function(T) markOf,
    required int Function(T) countOf,
    required ValueChanged<Set<T>> onChanged,
  }) {
    final tokens = context.tokens;
    final style = Theme.of(context).textTheme.bodySmall!;
    final compact = WindowSizeClass.of(context) == WindowSizeClass.compact;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(label, style: style.copyWith(color: tokens.textSecondary)),
        const SizedBox(height: 8),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            for (final value in values)
              FilterChip(
                key: Key('session-roster-filter-${keyOf(value)}'),
                selected: chosen.contains(value),
                showCheckmark: false,
                visualDensity: VisualDensity.standard,
                materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                padding: EdgeInsets.symmetric(
                  horizontal: 4,
                  vertical: compact ? 8 : 4,
                ),
                selectedColor: tokens.accentSurface,
                side: BorderSide(
                  color: chosen.contains(value)
                      ? tokens.textSecondary
                      : tokens.surface2,
                ),
                labelPadding: const EdgeInsets.symmetric(horizontal: 4),
                label: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    ExcludeSemantics(child: markOf(value)),
                    const SizedBox(width: 8),
                    Flexible(
                      child: Text(
                        nameOf(value),
                        overflow: TextOverflow.ellipsis,
                        style: style.copyWith(color: tokens.textPrimary),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Text(
                      countOf(value).toString(),
                      style: style.copyWith(color: tokens.textTertiary),
                    ),
                  ],
                ),
                onSelected: (on) => onChanged({
                  for (final item in chosen)
                    if (item != value) item,
                  if (on) value,
                }),
              ),
          ],
        ),
      ],
    );
  }

  void _commitDays() {
    if (_time != SessionActivityWindow.custom.name) return;
    final days = int.tryParse(_days.text.trim());
    if (days == null || days < 1 || days > 36500) {
      setState(() => _invalid = true);
      return;
    }
    setState(() => _invalid = false);
    if (days != _filters.customDays) {
      _change(_filters.copyWith(customDays: days));
    }
  }

  Widget _field(String label, Widget control) {
    final narrow =
        MediaQuery.sizeOf(context).width < 280 ||
        MediaQuery.textScalerOf(context).scale(14) > 20;
    final heading = Text(
      label,
      style: Theme.of(
        context,
      ).textTheme.bodySmall?.copyWith(color: context.tokens.textSecondary),
    );
    if (narrow) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [heading, const SizedBox(height: 4), control],
      );
    }
    return Row(
      children: [
        SizedBox(width: 80, child: heading),
        const SizedBox(width: 12),
        Expanded(child: control),
      ],
    );
  }

  void _stepDays(int amount) {
    final days = int.tryParse(_days.text.trim()) ?? _filters.customDays;
    _days.text = '${(days + amount).clamp(1, 36500)}';
    _commitDays();
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final counts = widget.counts(_filters);
    // A sheet has its handle above this, a panel nothing.
    final sheet = WindowSizeClass.of(context) == WindowSizeClass.compact;
    return Padding(
      padding: EdgeInsets.fromLTRB(16, sheet ? 0 : 16, 16, 16),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  l10n.sessionRosterFilters,
                  style: sheet
                      ? Theme.of(context).textTheme.titleMedium
                      : Theme.of(context).textTheme.labelLarge,
                ),
              ),
              IconButton(
                tooltip: l10n.close,
                onPressed: widget.onClose,
                icon: const StrokeIcon(StrokeGlyph.close),
              ),
            ],
          ),
          const SizedBox(height: 12),
          _several<SessionStatus>(
            l10n.sessionRosterFilterStatus,
            const [
              SessionStatus.needsInput,
              SessionStatus.working,
              SessionStatus.idle,
            ],
            chosen: _filters.statuses,
            keyOf: (status) => 'status-${status.name}',
            nameOf: (status) => sessionMark(context, status).label,
            markOf: SessionStatusMark.new,
            countOf: (status) => counts.statuses[status] ?? 0,
            onChanged: (statuses) =>
                _change(_filters.copyWith(statuses: statuses)),
          ),
          const SizedBox(height: 16),
          _several<String>(
            l10n.sessionRosterFilterAgent,
            {...counts.tools.keys, ..._filters.tools}.toList()..sort(
              (a, b) => sessionToolLabel(l10n, a).toLowerCase().compareTo(
                sessionToolLabel(l10n, b).toLowerCase(),
              ),
            ),
            chosen: _filters.tools,
            keyOf: (tool) => 'agent-$tool',
            nameOf: (tool) => sessionToolLabel(l10n, tool),
            markOf: (tool) =>
                SessionHarnessLogo(tool: tool, size: 16, tooltip: false),
            countOf: (tool) => counts.tools[tool] ?? 0,
            onChanged: (tools) => _change(_filters.copyWith(tools: tools)),
          ),
          const SizedBox(height: 12),
          _field(
            l10n.sessionRosterFilterActivity,
            AdaptivePicker<String>(
              key: const Key('session-roster-filter-activity'),
              title: l10n.sessionRosterFilterActivity,
              value: _time,
              searchable: false,
              options: [
                for (final (value, label) in [
                  ('lastHour', l10n.sessionRosterLastHour),
                  ('today', l10n.sessionRosterLast24Hours),
                  ('yesterday', l10n.sessionRosterYesterday),
                  ('last7Days', l10n.sessionRosterActivityLast7Days),
                  ('last30Days', l10n.sessionRosterActivityLast30Days),
                  ('any', l10n.sessionRosterActivityAny),
                  ('custom', l10n.sessionRosterCustom),
                  ('dates', l10n.sessionRosterOwnDates),
                ])
                  PickerOption(value: value, label: label),
              ],
              onChanged: _chooseTime,
            ),
          ),
          if (_time == RosterSpanKind.dates.name) ...[
            const SizedBox(height: 8),
            _day(
              'session-roster-date-from',
              l10n.sessionRosterDateFrom,
              from: true,
            ),
            const SizedBox(height: 8),
            _day(
              'session-roster-date-until',
              l10n.sessionRosterDateUntil,
              from: false,
            ),
          ],
          if (_time == SessionActivityWindow.custom.name) ...[
            const SizedBox(height: 8),
            _field(
              '',
              Row(
                children: [
                  Flexible(
                    child: Text(
                      l10n.sessionRosterLastPrefix,
                      style: Theme.of(context).textTheme.bodySmall,
                    ),
                  ),
                  const SizedBox(width: 8),
                  SizedBox(
                    width: 64,
                    child: CallbackShortcuts(
                      bindings: {
                        const SingleActivator(LogicalKeyboardKey.arrowUp): () =>
                            _stepDays(1),
                        const SingleActivator(
                          LogicalKeyboardKey.arrowDown,
                        ): () =>
                            _stepDays(-1),
                      },
                      child: Semantics(
                        label: l10n.sessionRosterFilterActivity,
                        child: TextField(
                          key: const Key('session-roster-custom-days'),
                          controller: _days,
                          focusNode: _daysFocus,
                          textAlign: TextAlign.center,
                          keyboardType: TextInputType.number,
                          style: Theme.of(context).textTheme.bodySmall,
                          decoration: InputDecoration(
                            border: InputBorder.none,
                            enabledBorder: InputBorder.none,
                            focusedBorder: InputBorder.none,
                            filled: true,
                            fillColor: context.tokens.surface2,
                            contentPadding: const EdgeInsets.all(8),
                            isDense: true,
                          ),
                          onSubmitted: (_) => _commitDays(),
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  Flexible(
                    child: Text(
                      l10n.sessionRosterDaysSuffix,
                      style: Theme.of(context).textTheme.bodySmall,
                    ),
                  ),
                ],
              ),
            ),
            if (_invalid)
              Text(
                l10n.sessionRosterInvalidDays,
                style: Theme.of(context).textTheme.bodySmall?.copyWith(
                  color: context.tokens.statusError,
                ),
              ),
          ],
          const SizedBox(height: 16),
          Row(
            key: const ValueKey('visibility-filter-row'),
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      l10n.sessionRosterShowHidden,
                      style: Theme.of(context).textTheme.bodySmall,
                    ),
                    const SizedBox(height: 4),
                    Text(
                      l10n.sessionRosterShowHiddenHelp,
                      style: Theme.of(context).textTheme.labelSmall?.copyWith(
                        color: context.tokens.textSecondary,
                      ),
                    ),
                  ],
                ),
              ),
              Switch(
                key: const Key('session-roster-show-hidden'),
                value: _filters.showHidden,
                onChanged: (value) =>
                    _change(_filters.copyWith(showHidden: value)),
              ),
            ],
          ),
          const SizedBox(height: 12),
          Row(
            key: const ValueKey('filter-panel-actions'),
            children: [
              Expanded(
                child: Align(
                  alignment: AlignmentDirectional.centerStart,
                  child: TextButton(
                    key: const Key('session-roster-clear-filters'),
                    onPressed: () {
                      _days.text = '3';
                      _invalid = false;
                      _change(
                        kDefaultRosterFilters.copyWith(query: _filters.query),
                      );
                    },
                    child: Text(l10n.sessionRosterResetFilters),
                  ),
                ),
              ),
              const SizedBox(width: 8),
              FilledButton(
                onPressed: () {
                  _commitDays();
                  if (!_invalid) widget.onClose();
                },
                child: Text(l10n.done),
              ),
            ],
          ),
        ],
      ),
    );
  }
}
