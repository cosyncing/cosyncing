import 'dart:async';
import 'dart:math' as math;

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_pins_controller.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

enum _Kind { up, project, folder }

typedef _Choice = ({_Kind kind, String path, String label});

/// The folder part of a path, up to and with its last separator.
String _folderOf(String text) => text == '~'
    ? '~/'
    : text.substring(0, text.lastIndexOf(RegExp(r'[\\/]')) + 1);

/// Where a session starts: the projects of this server, then the folders of
/// its computer. A path can be walked by taps alone.
class ProjectFolderField extends ConsumerStatefulWidget {
  /// Creates the field. [fieldKey] goes to the text field itself.
  const ProjectFolderField({
    required this.fieldKey,
    required this.controller,
    required this.enabled,
    required this.label,
    this.hint,
    super.key,
  });

  /// Key of the text field.
  final Key fieldKey;

  /// Holds the path.
  final TextEditingController controller;

  /// Whether the path can be changed.
  final bool enabled;

  /// Name of the field.
  final String label;

  /// Shown while the field is empty.
  final String? hint;

  @override
  ConsumerState<ProjectFolderField> createState() => _ProjectFolderFieldState();
}

class _ProjectFolderFieldState extends ConsumerState<ProjectFolderField> {
  final OverlayPortalController _portal = OverlayPortalController(
    debugLabel: 'folders',
  )..show();
  final _focus = FocusNode();
  final GlobalKey _markedKey = GlobalKey();
  bool _open = false;
  int _marked = -1;

  /// The folder that [_listing] answers for, or will.
  String? _folder;
  FolderListing? _listing;

  String get _text => widget.controller.text;

  @override
  void initState() {
    super.initState();
    widget.controller.addListener(_changed);
    _focus.addListener(_changed);
  }

  @override
  void dispose() {
    widget.controller.removeListener(_changed);
    _focus.dispose();
    super.dispose();
  }

  void _changed() {
    if (!_focus.hasFocus) _open = false;
    setState(() {});
    // Nothing is asked before somebody works on the path.
    if (_focus.hasFocus && _folder != _folderOf(_text)) unawaited(_ask());
  }

  Future<void> _ask() async {
    final folder = _folder = _folderOf(_text);
    _listing = null;
    try {
      final client = await ref.read(brokerClientProvider.future);
      final listing = await client?.listFolders(folder);
      if (mounted && _folder == folder) setState(() => _listing = listing);
    } on Object {
      // An older server cannot say. The projects are offered all the same.
    }
  }

  void _show() => setState(() {
    _open = true;
    _marked = -1;
  });

  void _choose(_Choice choice) {
    widget.controller.value = TextEditingValue(
      text: choice.path,
      selection: TextSelection.collapsed(offset: choice.path.length),
    );
    setState(() {
      _open = choice.kind != _Kind.project;
      _marked = -1;
    });
  }

  String _under(String parent, [String name = '']) {
    final slash = parent.contains(r'\') ? r'\' : '/';
    return (parent.endsWith(slash) ? parent : '$parent$slash') + name;
  }

  List<String> get _inside {
    final name = _text.substring(
      math.min(_folderOf(_text).length, _text.length),
    );
    return [
      for (final folder in _listing?.folders ?? const <String>[])
        if (folder.toLowerCase().startsWith(name.toLowerCase()) &&
            (name.startsWith('.') || !folder.startsWith('.')))
          folder,
    ];
  }

  List<_Choice> _choices(AppLocalizations l10n) {
    final text = _text;
    final folder = _folderOf(text);
    final walking = folder.isNotEmpty && folder.length >= text.length;
    final listing = _listing;
    final inside = _inside;
    // A project in the typed folder is one of its folders.
    final here = {
      if (listing != null && folder.isNotEmpty)
        for (final name in inside) _under(listing.path, name),
    };
    final projects = <String>{
      for (final pin
          in ref.read(sessionPinsProvider)?.items ?? const <RosterPin>[])
        if (pin.tool == null) pin.value,
      for (final session in ref.read(rosterSessionsProvider)) ?session.cwd,
    };
    return [
      if (walking && listing?.parent != null)
        (
          kind: _Kind.up,
          // Keeps the reader's own spelling, such as ~, while that is possible.
          path:
              RegExp(
                r'^(.*[\\/])(?!\.\.?[\\/]|~[\\/])[^\\/]+[\\/]$',
              ).firstMatch(folder)?[1] ??
              _under(listing!.parent!),
          label: l10n.newSessionFolderUp,
        ),
      if (!walking)
        for (final path
            in projects
                .where(
                  (path) =>
                      path.isNotEmpty &&
                      path != text &&
                      !here.contains(path) &&
                      path.toLowerCase().contains(text.toLowerCase()),
                )
                .take(8))
          (
            kind: _Kind.project,
            path: path,
            label: path
                .split(RegExp(r'[\\/]'))
                .lastWhere(
                  (part) => part.isNotEmpty,
                  orElse: () => path,
                ),
          ),
      for (final name in inside)
        (
          kind: _Kind.folder,
          path: _under(_under(folder.isEmpty ? '~' : folder, name)),
          label: name,
        ),
    ];
  }

  KeyEventResult _onKey(List<_Choice> choices, KeyEvent event) {
    final keyboard = HardwareKeyboard.instance;
    if (event is KeyUpEvent ||
        widget.controller.value.isComposingRangeValid ||
        keyboard.isControlPressed ||
        keyboard.isMetaPressed ||
        keyboard.isAltPressed) {
      return KeyEventResult.ignored;
    }
    final listed = _open && choices.isNotEmpty;
    final key = event.logicalKey;
    if (key == LogicalKeyboardKey.arrowDown ||
        key == LogicalKeyboardKey.arrowUp) {
      if (choices.isEmpty) return KeyEventResult.ignored;
      final step = key == LogicalKeyboardKey.arrowDown ? 1 : -1;
      setState(() {
        _marked = listed ? (_marked + step).clamp(0, choices.length - 1) : 0;
        _open = true;
      });
      WidgetsBinding.instance.addPostFrameCallback((_) {
        final row = _markedKey.currentContext;
        if (row == null || !row.mounted) return;
        for (final policy in [
          ScrollPositionAlignmentPolicy.keepVisibleAtEnd,
          ScrollPositionAlignmentPolicy.keepVisibleAtStart,
        ]) {
          unawaited(Scrollable.ensureVisible(row, alignmentPolicy: policy));
        }
      });
      return KeyEventResult.handled;
    }
    if (!listed) return KeyEventResult.ignored;
    if (key == LogicalKeyboardKey.escape) {
      setState(() => _open = false);
      return KeyEventResult.handled;
    }
    final tab = key == LogicalKeyboardKey.tab && !keyboard.isShiftPressed;
    if (!tab && key != LogicalKeyboardKey.enter) return KeyEventResult.ignored;
    // Tab completes what is typed, as in a terminal. With nothing to complete
    // it goes to the next field.
    final choice = _marked >= 0
        ? choices.elementAtOrNull(_marked)
        : tab && _folderOf(_text).length < _text.length
        ? choices.where((choice) => choice.kind == _Kind.folder).firstOrNull
        : null;
    if (choice == null) return KeyEventResult.ignored;
    _choose(choice);
    return KeyEventResult.handled;
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final listing = _listing;
    final name = _text.substring(
      math.min(_folderOf(_text).length, _text.length),
    );
    final missing =
        listing != null &&
        !listing.truncated &&
        (name.isEmpty
            ? !listing.exists
            : !listing.folders.any(
                (folder) => folder.toLowerCase().startsWith(name.toLowerCase()),
              ));
    final choices = _open && _focus.hasFocus
        ? _choices(l10n)
        : const <_Choice>[];
    return OverlayPortal.overlayChildLayoutBuilder(
      controller: _portal,
      overlayChildBuilder: (context, info) => choices.isEmpty
          ? const SizedBox.shrink()
          : _list(context, info, choices, l10n),
      child: Focus(
        canRequestFocus: false,
        skipTraversal: true,
        onKeyEvent: (_, event) => _onKey(
          choices.isEmpty ? _choices(l10n) : choices,
          event,
        ),
        child: TextField(
          key: widget.fieldKey,
          controller: widget.controller,
          focusNode: _focus,
          enabled: widget.enabled,
          autocorrect: false,
          enableSuggestions: false,
          keyboardType: TextInputType.url,
          onTap: _show,
          onChanged: (_) => _show(),
          decoration: InputDecoration(
            labelText: widget.label,
            hintText: widget.hint,
            helperText: missing
                ? l10n.newSessionFolderMissing
                : listing == null
                ? null
                : name.isEmpty
                ? listing.path
                : _under(listing.path, name),
            helperMaxLines: 2,
            helperStyle: missing
                ? TextStyle(color: context.tokens.statusNeedsInput)
                : null,
          ),
        ),
      ),
    );
  }

  Widget _list(
    BuildContext context,
    OverlayChildLayoutInfo info,
    List<_Choice> choices,
    AppLocalizations l10n,
  ) {
    final t = context.tokens;
    final media = MediaQuery.of(context);
    final field = MatrixUtils.transformRect(
      info.childPaintTransform,
      Offset.zero & info.childSize,
    );
    final below =
        info.overlaySize.height - media.viewInsets.bottom - field.bottom - 12;
    final above = field.top - media.padding.top - 12;
    final up = below < 180 && above > below;
    final small = Theme.of(context).textTheme.labelSmall?.copyWith(
      color: t.textSecondary,
    );
    return Positioned(
      left: field.left,
      width: field.width,
      top: up ? null : field.bottom + 4,
      bottom: up ? info.overlaySize.height - field.top + 4 : null,
      child: TextFieldTapRegion(
        child: ConstrainedBox(
          constraints: BoxConstraints(
            maxHeight: (up ? above : below).clamp(56, 300),
          ),
          child: Material(
            key: const Key('folder-choices'),
            color: t.surface,
            elevation: 8,
            shadowColor: t.textPrimary.withValues(alpha: .24),
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(t.radiusMd),
            ),
            clipBehavior: Clip.antiAlias,
            child: ListView.builder(
              shrinkWrap: true,
              padding: const EdgeInsets.all(8),
              itemCount:
                  choices.length + ((_listing?.truncated ?? false) ? 1 : 0),
              itemBuilder: (context, index) {
                if (index == choices.length) {
                  return Padding(
                    padding: const EdgeInsets.all(12),
                    child: Text(l10n.newSessionFolderMore, style: small),
                  );
                }
                final choice = choices[index];
                return InkWell(
                  key: index == _marked ? _markedKey : null,
                  canRequestFocus: false,
                  borderRadius: BorderRadius.circular(t.radiusSm),
                  onTap: () => _choose(choice),
                  child: Ink(
                    decoration: BoxDecoration(
                      color: index == _marked
                          ? t.accent.withValues(alpha: .12)
                          : null,
                      borderRadius: BorderRadius.circular(t.radiusSm),
                    ),
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 6,
                    ),
                    child: ConstrainedBox(
                      constraints: const BoxConstraints(minHeight: 36),
                      child: Row(
                        children: [
                          Icon(
                            switch (choice.kind) {
                              _Kind.up => Icons.subdirectory_arrow_left,
                              _Kind.project => Icons.folder_special_outlined,
                              _Kind.folder => Icons.folder_outlined,
                            },
                            size: 18,
                            color: t.textSecondary,
                          ),
                          const SizedBox(width: 10),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  choice.label,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                ),
                                if (choice.kind == _Kind.project)
                                  Text(
                                    choice.path,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: small,
                                  ),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                );
              },
            ),
          ),
        ),
      ),
    );
  }
}
