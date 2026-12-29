import 'dart:async';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_presentation.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_pins_controller.dart';
import 'package:cosyncing_client/src/features/sessions/roster/session_roster_projection.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Adds a pin at the end, or removes it without moving the other pins.
void toggleRosterPin(BuildContext context, RosterPins pins, RosterPin item) {
  final items = [...pins.items];
  if (!items.remove(item)) items.add(item);
  unawaited(_save(context, pins, items));
}

Future<void> _save(
  BuildContext context,
  RosterPins pins,
  List<RosterPin> items,
) async {
  final messenger = ScaffoldMessenger.of(context);
  final failure = AppLocalizations.of(context).sessionRosterPinsFailed;
  final controller = ProviderScope.containerOf(
    context,
    listen: false,
  ).read(sessionPinsProvider.notifier);
  // The row that launched this action can move or disappear immediately.
  if (!await controller.replace(pins, items) && messenger.mounted) {
    messenger.showSnackBar(SnackBar(content: Text(failure)));
  }
}

/// Opens the order of the pins. Shown when at least two of them can move.
class PinOrderButton extends StatelessWidget {
  /// Reorders the visible slots, preserving hidden pins in place.
  const PinOrderButton({required this.pins, required this.visible, super.key});

  /// Full list at the time the sheet opened.
  final RosterPins pins;

  /// Pin labels and rows that survive search and hiding.
  final Map<RosterPin, SessionProjectGroup?> visible;

  Future<void> _reorder(BuildContext context) async {
    final l = AppLocalizations.of(context);
    final order = visible.keys.toList();
    final done = await showModalBottomSheet<bool>(
      context: context,
      showDragHandle: true,
      builder: (context) => SafeArea(
        minimum: const EdgeInsets.only(bottom: 12),
        child: StatefulBuilder(
          builder: (context, setState) => Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: Row(
                  children: [
                    Expanded(child: Text(l.filePinned)),
                    TextButton(
                      onPressed: () => Navigator.pop(context, true),
                      child: Text(l.done),
                    ),
                  ],
                ),
              ),
              Flexible(
                child: ReorderableListView.builder(
                  shrinkWrap: true,
                  buildDefaultDragHandles: false,
                  itemCount: order.length,
                  onReorderItem: (from, to) => setState(() {
                    order.insert(to, order.removeAt(from));
                  }),
                  itemBuilder: (context, index) {
                    final pin = order[index];
                    final group = visible[pin];
                    final label = group == null
                        ? l.sessionRosterMissingSession
                        : pin.tool == null
                        ? group.label
                        : knownSessionTitle([
                                group.rows.first.session.title,
                              ], sessionId: pin.value) ??
                              l.sessionDetailTitleUntitled;
                    return ListTile(
                      key: ValueKey(pin),
                      trailing: ReorderableDragStartListener(
                        index: index,
                        child: const SizedBox.square(
                          dimension: 40,
                          child: Icon(Icons.drag_handle, size: 20),
                        ),
                      ),
                      title: Text(
                        label,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                      subtitle: group == null
                          ? null
                          : Text(
                              pin.tool == null ? pin.value : group.label,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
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
    if (done != true || !context.mounted) return;
    var index = 0;
    await _save(context, pins, [
      for (final item in pins.items)
        if (visible.containsKey(item)) order[index++] else item,
    ]);
  }

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: () => unawaited(_reorder(context)),
      child: Padding(
        // The same line and height as the section's name.
        padding: const EdgeInsets.fromLTRB(12, 20, 12, 8),
        child: Text(
          AppLocalizations.of(context).sessionRosterReorder,
          style: Theme.of(
            context,
          ).textTheme.labelMedium?.copyWith(color: context.tokens.textTertiary),
        ),
      ),
    );
  }
}
