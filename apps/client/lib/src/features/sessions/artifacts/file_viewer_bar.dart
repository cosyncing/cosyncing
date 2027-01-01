import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/design/window_size_class.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_renderers.dart';
import 'package:flutter/material.dart';

/// What an open file puts into the one bar it shares with its session.
class FileViewerBarParts {
  /// Creates the parts, [owner] being the view they belong to.
  const FileViewerBarParts({
    required this.owner,
    required this.menu,
    this.faces,
    this.find,
  });

  /// The view that put them here. They end with it.
  final State owner;

  /// The switch between the file's two faces, where it has two.
  final Widget? faces;

  /// Opens the search line, where there is text to search.
  final Widget? find;

  /// The file's own menu: what it is, and what can be done with it. Without
  /// room for [find] the menu takes it in.
  final Widget Function({required bool withFind}) menu;
}

/// Says that the page around a file view has the one bar of both.
class FileViewerBarScope extends InheritedWidget {
  /// Offers [parts] to the file view in [child].
  const FileViewerBarScope({
    required this.parts,
    required super.child,
    super.key,
  });

  /// Filled by the file view after each of its builds.
  final ValueNotifier<FileViewerBarParts?> parts;

  /// The place for the parts, or null where a file view has its own bar.
  static ValueNotifier<FileViewerBarParts?>? of(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<FileViewerBarScope>()?.parts;

  @override
  bool updateShouldNotify(FileViewerBarScope oldWidget) =>
      parts != oldWidget.parts;
}

/// Switches between a file as it is meant to look and its text.
class FileFaceSwitch extends StatelessWidget {
  /// Creates the switch.
  const FileFaceSwitch({
    required this.mode,
    required this.onChanged,
    required this.sourceLabel,
    required this.renderedLabel,
    this.table = false,
    super.key,
  });

  /// The shown face.
  final FileViewMode mode;

  /// Shows the other one.
  final ValueChanged<FileViewMode> onChanged;

  /// Names the text.
  final String sourceLabel;

  /// Names the look.
  final String renderedLabel;

  /// Whether the look is a table.
  final bool table;

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final height = WindowSizeClass.of(context) == WindowSizeClass.compact
        ? 36.0
        : 40.0;
    Widget face(FileViewMode to, StrokeGlyph glyph, String label) {
      final shown = to == mode;
      return Tooltip(
        message: label,
        excludeFromSemantics: true,
        child: Semantics(
          button: true,
          selected: shown,
          label: label,
          child: GestureDetector(
            key: Key('file-viewer-mode-${to.name}'),
            behavior: HitTestBehavior.opaque,
            onTap: shown ? null : () => onChanged(to),
            // The whole height of the bar takes the tap, not just the picture.
            child: SizedBox(
              width: 32,
              height: height,
              child: Center(
                child: Container(
                  width: 30,
                  height: 22,
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: shown ? tokens.raised : null,
                    borderRadius: BorderRadius.circular(6),
                  ),
                  child: StrokeIcon(
                    glyph,
                    size: 15,
                    color: shown ? tokens.textPrimary : tokens.textSecondary,
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    }

    return Stack(
      alignment: Alignment.center,
      children: [
        Positioned.fill(
          child: Center(
            child: Container(
              height: 26,
              decoration: BoxDecoration(
                color: tokens.surface2,
                borderRadius: BorderRadius.circular(8),
              ),
            ),
          ),
        ),
        Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            face(
              FileViewMode.rendered,
              table ? StrokeGlyph.table : StrokeGlyph.show,
              renderedLabel,
            ),
            face(FileViewMode.source, StrokeGlyph.code, sourceLabel),
          ],
        ),
      ],
    );
  }
}
