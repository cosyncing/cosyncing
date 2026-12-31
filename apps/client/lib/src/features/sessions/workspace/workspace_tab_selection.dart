import 'dart:async';

import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_ref.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/file_panes_controller.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Transient selection for one tab strip, separate from its active destination.
@immutable
class WorkspaceTabSelection {
  /// An empty selection, or a keyed group with a stable range anchor.
  const WorkspaceTabSelection({this.keys = const {}, this.anchor});

  /// Tabs included in the next group action.
  final Set<String> keys;

  /// Fixed beginning of a Shift-click range.
  final String? anchor;
}

/// The selection region of one place's session tabs.
String sessionTabsRegion({required bool second}) =>
    second ? 'sessions:second' : 'sessions';

/// Source-scoped selection shared across compact and expanded tab strips.
final NotifierProviderFamily<
  WorkspaceTabSelectionController,
  WorkspaceTabSelection,
  String
>
workspaceTabSelectionProvider =
    NotifierProvider.family<
      WorkspaceTabSelectionController,
      WorkspaceTabSelection,
      String
    >(
      WorkspaceTabSelectionController.new,
    );

/// Applies desktop selection gestures without navigating modified clicks.
class WorkspaceTabSelectionController
    extends FamilyNotifier<WorkspaceTabSelection, String> {
  @override
  WorkspaceTabSelection build(String region) {
    ref
      ..watch(activeBrokerProfileProvider)
      ..listen(openSessionsControllerProvider, (previous, next) {
        final second = region == sessionTabsRegion(second: true);
        final sessions = second || region == sessionTabsRegion(second: false);
        if (sessions) {
          final active = next.valueOrNull?.tabOf(second: second);
          final valid = {
            for (final tab
                in next.valueOrNull?.side(second: second) ??
                    const <SessionRef>[])
              tab.key,
          };
          state = previous?.valueOrNull?.tabOf(second: second) != active
              ? WorkspaceTabSelection(
                  keys: {if (active != null) active},
                  anchor: active,
                )
              : WorkspaceTabSelection(
                  keys: state.keys.intersection(valid),
                  anchor: state.anchor,
                );
        }
        if (!sessions &&
            previous?.valueOrNull?.activeKey != next.valueOrNull?.activeKey) {
          state = const WorkspaceTabSelection();
        }
      });
    if (region.startsWith('files:')) {
      ref.listen(filePanesControllerProvider, (previous, next) {
        final valid =
            next.valueOrNull?.panes.map((pane) => pane.key).toSet() ??
            <String>{};
        state = WorkspaceTabSelection(
          keys: state.keys.intersection(valid),
          anchor: state.anchor,
        );
      });
    }
    return const WorkspaceTabSelection();
  }

  /// Returns true for a plain click that should activate its destination.
  bool select(String key, List<String> ordered, String? active) {
    final keyboard = HardwareKeyboard.instance;
    final toggle = keyboard.isControlPressed || keyboard.isMetaPressed;
    final range = keyboard.isShiftPressed;
    final kept =
        state.anchor == null &&
            state.keys.isEmpty &&
            active != null &&
            ordered.contains(active)
        ? <String>{active}
        : state.keys.intersection(ordered.toSet());
    final anchor = ordered.contains(state.anchor) ? state.anchor : active;
    if (range) {
      final from = ordered.indexOf(anchor ?? key);
      final to = ordered.indexOf(key);
      final start = from < 0 ? to : from;
      final keys = ordered
          .sublist(start < to ? start : to, (start > to ? start : to) + 1)
          .toSet();
      state = WorkspaceTabSelection(
        keys: toggle ? {...kept, ...keys} : keys,
        anchor: anchor ?? key,
      );
    } else if (toggle) {
      if (!kept.add(key)) kept.remove(key);
      state = WorkspaceTabSelection(keys: kept, anchor: key);
    } else {
      state = WorkspaceTabSelection(keys: {key}, anchor: key);
    }
    return !toggle && !range;
  }

  /// Collapses a selection to the active destination (or clears it).
  void reset([String? active]) => state = WorkspaceTabSelection(
    keys: active == null ? const {} : {active},
    anchor: active,
  );
}

/// Modified clicks select rather than start a drag.
bool get workspaceTabModifiersPressed =>
    HardwareKeyboard.instance.isControlPressed ||
    HardwareKeyboard.instance.isMetaPressed ||
    HardwareKeyboard.instance.isShiftPressed;

/// Moves modified selection into the strip's keyboard scope. This keeps web
/// close chords out of the composer's AltGr character-entry guard.
void focusWorkspaceTabSelection(BuildContext context) {
  if (workspaceTabModifiersPressed) {
    FocusScope.of(context).requestFocus();
  }
}

/// Lets a vertical wheel move a horizontal tab list. The inner scrollable
/// gets first choice of horizontal and Shift-wheel events, so each gesture
/// is applied once.
void scrollWorkspaceTabs(
  ScrollController controller,
  PointerSignalEvent event,
) {
  if (event is! PointerScrollEvent || !controller.hasClients) return;
  final keyboard = HardwareKeyboard.instance;
  if (keyboard.isControlPressed || keyboard.isMetaPressed) return;
  final position = controller.position;
  if (!position.hasContentDimensions) return;
  final delta = event.scrollDelta.dx != 0
      ? event.scrollDelta.dx
      : event.scrollDelta.dy;
  if (delta == 0 ||
      (delta < 0 && position.pixels <= position.minScrollExtent) ||
      (delta > 0 && position.pixels >= position.maxScrollExtent)) {
    return;
  }
  GestureBinding.instance.pointerSignalResolver.register(event, (_) {
    position.pointerScroll(delta);
    event.respond(allowPlatformDefault: false);
  });
}

/// How long a finger rests on a tab before the tab comes off and can be moved.
const workspaceTabLiftDelay = Duration(milliseconds: 300);

/// How long a finger rests on a tab, without moving it, before its menu opens.
const workspaceTabHoldDelay = Duration(milliseconds: 900);

/// The touch that landed on a button of a tab, which must not lift the tab.
int _buttonPointer = -1;

/// Keeps a slow press on a button inside a tab from lifting the tab.
class WorkspaceTabButton extends StatelessWidget {
  /// Wraps the button.
  const WorkspaceTabButton({required this.child, super.key});

  /// The button.
  final Widget child;

  @override
  Widget build(BuildContext context) => Listener(
    onPointerDown: (event) => _buttonPointer = event.pointer,
    child: child,
  );
}

/// Lets a tab be moved: with a mouse at once, by touch after a short hold.
class WorkspaceTabReorderListener extends StatelessWidget {
  /// Keeps touch scrolling and ordinary mouse dragging available.
  const WorkspaceTabReorderListener({
    required this.index,
    required this.onTap,
    required this.child,
    this.onHold,
    this.pull,
    super.key,
  });

  /// Current visual position in the reorderable strip.
  final int index;

  /// Selects the tab. A slow tap has lifted it already when the finger goes.
  final VoidCallback onTap;

  /// Opens what a longer hold is for, once the tab is back in its place.
  final ValueChanged<Offset>? onHold;

  /// Follows a tab that is moved out of its strip.
  final WorkspaceTabPull? pull;

  /// The tab content.
  final Widget child;

  @override
  Widget build(BuildContext context) => Listener(
    onPointerDown: (event) {
      final mouse = event.kind == PointerDeviceKind.mouse;
      if (mouse &&
          (event.buttons != kPrimaryMouseButton ||
              workspaceTabModifiersPressed)) {
        return;
      }
      if (!mouse && event.pointer == _buttonPointer) return;
      final list = SliverReorderableList.of(context);
      final pulling = switch (pull) {
        final pull? => _TabPull(list, event, pull, mouse: mouse),
        null => null,
      };
      if (!mouse) {
        _TabHold(list, event, onTap: onTap, onHold: onHold, pulling: pulling);
      }
      list.startItemDragReorder(
        index: index,
        event: event,
        recognizer:
            (mouse
                  ? ImmediateMultiDragGestureRecognizer(debugOwner: this)
                  : DelayedMultiDragGestureRecognizer(
                      delay: workspaceTabLiftDelay,
                      debugOwner: this,
                    ))
              ..gestureSettings = MediaQuery.maybeGestureSettingsOf(context),
      );
    },
    child: child,
  );
}

/// Where a tab can go besides another place in its strip.
abstract interface class WorkspaceTabPull {
  /// The tab is over [position] of the window now, or let go of (null).
  void moveTo(Offset? position);

  /// What letting go at [position] does, or null where it does nothing and
  /// the tab stays with its strip.
  VoidCallback? dropAt(Offset position);
}

/// Follows a tab from the press on, since a lifted tab leaves its strip.
class _TabPull {
  _TabPull(this._list, this._down, this._pull, {required bool mouse}) {
    GestureBinding.instance.pointerRouter.addRoute(_down.pointer, _follow);
    if (mouse) {
      _lifted = true;
    } else {
      _lift = Timer(workspaceTabLiftDelay, () => _lifted = true);
    }
  }

  final SliverReorderableListState _list;
  final PointerDownEvent _down;
  final WorkspaceTabPull _pull;
  Timer? _lift;
  bool _lifted = false;
  bool _moving = false;

  void _follow(PointerEvent event) {
    if (event is PointerMoveEvent) {
      if (!_moving &&
          (event.position - _down.position).distance <= kTouchSlop) {
        return;
      }
      // A finger that moves before the tab is lifted scrolls the strip.
      if (!_lifted) return _end();
      _moving = true;
      _pull.moveTo(event.position);
    } else if (event is PointerUpEvent) {
      final act = _moving ? _pull.dropAt(event.position) : null;
      _end();
      if (act == null) return;
      if (_list.mounted) _list.cancelReorder();
      act();
    } else if (event is PointerCancelEvent) {
      _end();
    }
  }

  void _end() {
    _lift?.cancel();
    GestureBinding.instance.pointerRouter.removeRoute(_down.pointer, _follow);
    if (_moving) _pull.moveTo(null);
  }
}

/// One finger resting on a tab.
///
/// Follows the pointer itself: a tab that is lifted leaves the list, and its
/// widget with it.
class _TabHold {
  _TabHold(
    this._list,
    this._down, {
    required this.onTap,
    this.onHold,
    _TabPull? pulling,
  }) {
    GestureBinding.instance.pointerRouter.addRoute(_down.pointer, _follow);
    _timers = [
      Timer(workspaceTabLiftDelay, () {
        _lifted = true;
        unawaited(HapticFeedback.selectionClick());
      }),
      if (onHold != null)
        Timer(workspaceTabHoldDelay, () {
          _end();
          // The finger now belongs to what opens.
          pulling?._end();
          if (!_list.mounted) return;
          _list.cancelReorder();
          unawaited(HapticFeedback.mediumImpact());
          onHold!(_down.position);
        }),
    ];
  }

  final SliverReorderableListState _list;
  final PointerDownEvent _down;
  final VoidCallback onTap;
  final ValueChanged<Offset>? onHold;
  late final List<Timer> _timers;
  bool _lifted = false;

  void _follow(PointerEvent event) {
    final moved = (event.position - _down.position).distance > kTouchSlop;
    if (event is PointerUpEvent && _lifted && !moved) onTap();
    if (moved || event is PointerUpEvent || event is PointerCancelEvent) _end();
  }

  void _end() {
    for (final timer in _timers) {
      timer.cancel();
    }
    GestureBinding.instance.pointerRouter.removeRoute(_down.pointer, _follow);
  }
}

/// A tab while it is moved, above the others.
Widget liftedWorkspaceTab(
  Widget child,
  int index,
  Animation<double> animation,
) => Builder(
  builder: (context) => Material(
    color: context.tokens.surface2,
    borderRadius: BorderRadius.circular(context.tokens.radiusMd),
    elevation: 4,
    child: child,
  ),
);

/// Lets Escape reset selection after any inner popup has handled the key.
class WorkspaceTabSelectionRegion extends ConsumerStatefulWidget {
  /// Adds Escape handling to one selection region.
  const WorkspaceTabSelectionRegion({
    required this.region,
    required this.activeKey,
    required this.child,
    super.key,
  });

  /// Source-local selection identity.
  final String region;

  /// Destination to retain when clearing a group.
  final String? activeKey;

  /// Strip receiving selection gestures.
  final Widget child;
  @override
  ConsumerState<WorkspaceTabSelectionRegion> createState() =>
      _WorkspaceTabSelectionRegionState();
}

class _WorkspaceTabSelectionRegionState
    extends ConsumerState<WorkspaceTabSelectionRegion> {
  final _scope = FocusScopeNode(
    debugLabel: 'Workspace tab selection',
    traversalEdgeBehavior: TraversalEdgeBehavior.parentScope,
  );

  @override
  void dispose() {
    _scope.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final region = widget.region;
    if (!TickerMode.valuesOf(context).enabled &&
        ref.watch(workspaceTabSelectionProvider(region)).keys.isNotEmpty) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (context.mounted && !TickerMode.valuesOf(context).enabled) {
          ref.read(workspaceTabSelectionProvider(region).notifier).reset();
        }
      });
    }
    return FocusScope(
      node: _scope,
      onKeyEvent: (_, event) {
        if (event is! KeyDownEvent ||
            event.logicalKey != LogicalKeyboardKey.escape) {
          return KeyEventResult.ignored;
        }
        final selection = ref.read(workspaceTabSelectionProvider(region));
        if ((selection.keys.isEmpty && selection.anchor == null) ||
            (selection.keys.length == 1 &&
                selection.keys.contains(widget.activeKey) &&
                selection.anchor == widget.activeKey)) {
          return KeyEventResult.ignored;
        }
        ref
            .read(workspaceTabSelectionProvider(region).notifier)
            .reset(widget.activeKey);
        return KeyEventResult.handled;
      },
      child: widget.child,
    );
  }
}
