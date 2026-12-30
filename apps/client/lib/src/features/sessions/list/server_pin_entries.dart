part of 'session_list_pane.dart';

/// All servers uses the same folding headers but opens rows on their owner.
Iterable<Widget> serverPinEntries(
  BuildContext context,
  SessionRosterProjection projection, {
  required bool Function(RosterPin) expanded,
  required ValueChanged<RosterPin> toggle,
  required ValueChanged<SessionProjectGroup> onNew,
  required Widget Function(SessionRosterRow, String) sessionRow,
}) sync* {
  final l = AppLocalizations.of(context);
  yield const _RosterSectionLabel(
    pinned: true,
    activity: SessionActivityWindow.any,
  );
  for (final entry in projection.pinned.entries) {
    final group = entry.value;
    final pin = entry.key;
    if (group == null) {
      yield Text(l.sessionRosterMissingSession);
      continue;
    }
    if (pin.tool == null) {
      yield _ProjectHeader(
        key: ValueKey(pin),
        group: group,
        topGap: 0,
        pins: null,
        signals: _projectSignals(group, projection.lineage, const {}),
        collapsed: !expanded(pin),
        onToggleCollapsed: () => toggle(pin),
        onNew: () => onNew(group),
        onRename: null,
        hidden: false,
        leftSwipeHides: false,
        hideDisabledReason: () => null,
        onToggleHidden: null,
      );
      if (!expanded(pin)) continue;
      if (group.rows.isEmpty) yield Text(l.sessionsEmptyWindowTitle);
    }
    for (final row in group.rows) {
      yield sessionRow(row, group.label);
    }
  }
}
