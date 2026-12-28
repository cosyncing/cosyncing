import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// The workspace pane that owns keyboard input, shortcuts and the composer.
///
/// Exactly one at a time — that is what separates it from
/// `visibleAttentionSessionsProvider`, which is a set. "Focused" and "visible"
/// were one `activeKey` until the split pane needed them apart: a pane can be
/// on screen, ticking and suppressing its own notifications while a different
/// pane takes the keystrokes.
///
/// The value is a `WorkspacePaneKey.key`: a session pane's while the
/// transcript holds focus, a file pane's once the reader clicks into the
/// second pane. `workspacePaneSessionKey` recovers the session from either,
/// which is what the prompt-target signals read — a focused file does not move
/// where typing goes, and both surfaces say so rather than leaving the reader
/// to find out by pressing a key.
///
/// Null means no pane holds focus — an empty workspace, or a navigation branch
/// that is offstage.
final focusedPaneProvider = StateProvider<String?>((_) => null);

/// Tracks which pane should receive shortcuts on pointer or keyboard focus.
class WorkspaceFocusablePane extends ConsumerWidget {
  /// Wraps [child] as the pane addressed by [paneKey].
  const WorkspaceFocusablePane({
    required this.paneKey,
    required this.child,
    super.key,
  });

  /// The `WorkspacePaneKey.key` this pane publishes when it takes focus, or
  /// null when there is no pane here to focus (an empty workspace).
  final String? paneKey;

  /// The pane content.
  final Widget child;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final key = paneKey;
    return Focus(
      canRequestFocus: false,
      onFocusChange: (focused) {
        if (focused && key != null) {
          ref.read(focusedPaneProvider.notifier).state = key;
        }
      },
      child: Listener(
        // Pointer-down rather than a tap: focus has to move before the press
        // reaches whatever was clicked, and a translucent listener sees the
        // event without taking it, so the control underneath still gets it.
        behavior: HitTestBehavior.translucent,
        onPointerDown: key == null
            ? null
            : (_) {
                final notifier = ref.read(focusedPaneProvider.notifier);
                if (notifier.state != key) notifier.state = key;
              },
        child: child,
      ),
    );
  }
}
