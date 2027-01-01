import 'dart:async';
import 'dart:math' as math;

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_fonts.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/design/window_size_class.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_html_renderer.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_json_renderer.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_json_tree.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_media_view.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_notebook_renderer.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_renderers.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_renderers_builtin.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_source_body.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_table_renderer.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/file_viewer_bar.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/html_document_storage.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_file_browser.dart';
import 'package:cosyncing_client/src/formatting/file_size.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

/// What the pane is showing.
///
/// A sealed union rather than a bag of nullable fields: every state below is a
/// different *panel*, and the compiler should refuse a pane that is somehow
/// loading and gone at once.
sealed class FileViewerContent {
  const FileViewerContent({required this.path, required this.displayName});

  /// Workspace-relative path, known before the read resolves.
  final String path;

  /// Basename used in the header.
  final String displayName;
}

/// The bounded read is in flight.
final class FileViewerReading extends FileViewerContent {
  /// Creates the reading state.
  const FileViewerReading({required super.path, required super.displayName});
}

/// Decoded text or a lazy media source, ready to render.
final class FileViewerSource extends FileViewerContent {
  /// Creates the source state from a resolved [preview].
  FileViewerSource({required this.preview})
    : super(path: preview.path, displayName: preview.displayName);

  /// The broker's bounded read.
  final SessionFilePreview preview;
}

/// The path stopped resolving after the file was opened.
final class FileViewerGone extends FileViewerContent {
  /// Creates the gone state.
  const FileViewerGone({required super.path, required super.displayName});
}

/// Bytes the viewer will not guess at.
///
/// Named rather than rendered: `decodeSessionFileReadText` would hand back
/// mojibake for these, and a wall of replacement characters is a worse answer
/// than saying what the bytes are.
final class FileViewerUnsupported extends FileViewerContent {
  /// Creates the unsupported state.
  const FileViewerUnsupported({
    required super.path,
    required super.displayName,
    required this.typeLabel,
    required this.size,
  });

  /// MIME or human type name, e.g. `image/png`.
  final String typeLabel;

  /// Full file size in bytes.
  final int size;
}

/// The host does not serve workspace files.
///
/// `httpWorkspaceBrowsing` defaults off, so this is the state most installs
/// land in. It is a first-class panel, never a toast: the reader has to be
/// told what the gate is and what turning it on costs.
final class FileViewerGateClosed extends FileViewerContent {
  /// Creates the closed-gate state carrying the host's own [explanation].
  const FileViewerGateClosed({
    required super.path,
    required super.displayName,
    required this.explanation,
  });

  /// The broker's own wording for why the gate is shut.
  final String explanation;
}

/// Read-only file surface: sticky header, host notices, and a lazy body.
///
/// Replaces the `AlertDialog` preview. A widget rather than a route or a
/// dialog, so the same code serves the Files slot, the second split pane and
/// the compact drill-in route with no behavioural difference.
///
/// Two rules shape the whole build and are worth stating before the code:
///
/// * Loading and chrome stay static. Only explicitly opened media animates,
///   and its decoder is released when hidden or closed.
/// * **Selection covers the body and nothing else.** Chrome sits in
///   `SelectionContainer.disabled` so a drag copies source, not headers —
///   the `_MonospaceDetailSection` pattern.
class FileViewerPane extends StatefulWidget {
  /// Creates a file viewer.
  const FileViewerPane({
    required this.content,
    required this.sessionLabel,
    required this.toolColor,
    this.onClose,
    this.onBrowseFiles,
    this.onRetry,
    this.initialView,
    this.onModeChanged,
    this.onAnchorHandled,
    this.offsetForMode,
    this.onViewChanged,
    this.onOpenExternally,
    this.onOpenWith,
    this.onDownload,
    this.documentStorage,
    super.key,
  });

  /// What to show.
  final FileViewerContent content;

  /// Owning session, already formatted as `tool · title`.
  ///
  /// Formatted by the caller because the pane holds no session types; the
  /// `·` separator is a literal, not a translatable string.
  final String sessionLabel;

  /// Identity color of the owning session's tool.
  ///
  /// The only tool hue in the file surface — everything else is neutral ink,
  /// so a file pane never reads as a second session.
  final Color toolColor;

  /// Closes this file.
  final VoidCallback? onClose;

  /// Re-browses the workspace from a state panel.
  final VoidCallback? onBrowseFiles;

  /// Re-issues the read from a state panel.
  final VoidCallback? onRetry;

  /// The face and offset to open on, when this pane is resuming a read.
  ///
  /// Null on a fresh open, where the renderer's own default face and the top
  /// of the file are correct. Set when the same file is being handed between
  /// the split's second pane and the compact route across a resize.
  final FilePaneView? initialView;

  /// Explicit reader choice, separate from the default and line navigation.
  final ValueChanged<FileViewMode>? onModeChanged;

  /// Consumes a transient line-navigation request once the source is ready.
  final VoidCallback? onAnchorHandled;

  /// Restores the reading position of the other face.
  final double Function(FileViewMode)? offsetForMode;

  /// Reports the face and offset, so a crossing can resume where this left off.
  final ValueChanged<FilePaneView>? onViewChanged;

  /// Hands this file to the platform browser, reporting whether it opened.
  ///
  /// Supplied by whoever mounts the pane rather than done here: staging a
  /// local copy needs `dart:io` and the owning session's identity, and the
  /// pane holds neither. Null where there is nothing to hand off to, which is
  /// also what keeps the action from appearing on platforms that render HTML
  /// in place.
  final Future<bool> Function()? onOpenExternally;

  /// Downloads on demand and asks the OS to choose a file handler.
  final Future<bool> Function()? onOpenWith;

  /// Saves the whole file through the host's transfer path.
  ///
  /// Every platform, and every file the host can fetch — text, media and
  /// bytes the pane will not preview alike. Hidden while reading and once a
  /// file is gone. The host owns progress and outcome copy, exactly as the
  /// Files list's own download does; the pane only keeps a second tap from
  /// queueing a duplicate while one is starting.
  final Future<void> Function()? onDownload;

  /// Durable `localStorage` for an interactive rendering of this document.
  ///
  /// Supplied by the host, which knows the document's identity; null keeps a
  /// page's storage for its own lifetime only.
  final HtmlDocumentStorage? documentStorage;

  @override
  State<FileViewerPane> createState() => _FileViewerPaneState();
}

/// Below this header width the owning-session label yields the row.
///
/// Measured in a browser rather than guessed. At the split pane's default
/// 420dp the header also carries the mode toggle, wrap, copy and close, and
/// what was left for the owner was `fro…` — which cost the file name its last
/// characters and told the reader nothing. Above this there is room for both;
/// below it the name takes the row, and the Files slot, which is far wider,
/// still names the session it belongs to.
const double _ownerLabelMinWidth = 560;

/// Below this header width, a file with a Source/Rendered toggle folds Copy,
/// Download and Open with into one menu.
///
/// The toggle is about 136dp and each phone-sized action button 44dp, so on
/// a 360–430dp phone the inline row (toggle, wrap, three actions, close and
/// insets) would leave the file name under 40dp, or overflow outright. Wider
/// headers keep every action one tap away.
const double _inlineActionsMinWidth = 480;

class _FileViewerPaneState extends State<FileViewerPane> {
  /// The one vertical controller. Anchor reveal, restore-on-reopen and any
  /// scroll-to-line all drive this object, which is what the dialog's
  /// constructed-but-unattached controller never did.
  final ScrollController _vertical = ScrollController();

  /// Follows [_vertical] so the pinned gutter tracks the body.
  final ScrollController _gutter = ScrollController();

  /// One horizontal offset for the whole code body.
  ///
  /// Per body, never per line: independently scrolling lines would destroy
  /// the column alignment that is the entire point of having a gutter.
  final ScrollController _horizontal = ScrollController();

  /// Source wraps by default; explicit line navigation opens unwrapped.
  ///
  /// The reveal places a line by its row index times one fixed row height,
  /// which is exact only while rows do not wrap. A jump to line 4,120 that
  /// lands a screen early reads as a wrong link, so a navigation that carries
  /// a line starts unwrapped and the toggle is one tap away.
  late bool _wrap = !_navigatesToLine(widget.content);
  bool _opening = false;
  bool _downloading = false;
  bool _revealScheduled = false;
  FileViewMode _mode = FileViewMode.source;
  bool _explicitMode = false;
  bool _anchorHandled = false;
  int? _displayAnchor;
  bool _renderFailed = false;
  final Map<FileViewMode, double> _modeOffsets = {};

  /// Whether [FileViewerPane.initialView]'s offset has been applied.
  ///
  /// One-shot: it is a handoff, not a binding. Re-applying it would fight
  /// every subsequent scroll.
  bool _restoredOffset = false;

  /// Memoized per-file renderer preparation.
  ///
  /// Keyed rather than recomputed because a preparer walks the whole file: the
  /// code renderer's carry pass over a 1 MB payload must not run again every
  /// time the wrap toggle flips.
  String? _preparedKey;
  String? _preparedText;
  FileRendererDescriptor? _descriptor;
  Object? _preparedState;
  FileRenderNotice? _preparedNotice;
  List<String> _lines = const [];

  /// The search in this file: null while its line is closed.
  TextEditingController? _find;
  final _findFocus = FocusNode();
  FileMatches _matches = const FileMatches.none();

  @override
  void initState() {
    super.initState();
    _vertical
      ..addListener(_syncGutter)
      ..addListener(_reportView);
    _scheduleAnchorReveal();
    _scheduleOffsetRestore();
  }

  @override
  void didUpdateWidget(covariant FileViewerPane oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.content is FileViewerSource &&
        widget.content is FileViewerSource &&
        (widget.content as FileViewerSource).preview.anchorLine != null &&
        (oldWidget.content as FileViewerSource).preview.anchorLine !=
            (widget.content as FileViewerSource).preview.anchorLine) {
      _anchorHandled = false;
      _preparedKey = null;
      _explicitMode = false;
      _restoredOffset = false;
      if (_navigatesToLine(widget.content)) _wrap = false;
      _scheduleAnchorReveal();
      _scheduleOffsetRestore();
    }
    if (oldWidget.content.path != widget.content.path) {
      _anchorHandled = false;
      _displayAnchor = null;
      _find?.clear();
      _matches = const FileMatches.none();
      _wrap = !_navigatesToLine(widget.content);
      _explicitMode = false;
      _modeOffsets.clear();
      _restoredOffset = false;
      // _mode is not reset here: the next _resolve sets it from the incoming
      // file's own renderer, which is not always source.
      _scheduleAnchorReveal();
      _scheduleOffsetRestore();
    } else if (oldWidget.content is! FileViewerSource &&
        widget.content is FileViewerSource) {
      if ((widget.content as FileViewerSource).preview.anchorLine != null) {
        _anchorHandled = false;
        _preparedKey = null;
        if (_navigatesToLine(widget.content)) _wrap = false;
      }
      _scheduleAnchorReveal();
      _scheduleOffsetRestore();
    }
  }

  /// Whether [content] asks to land on a line the preview actually holds.
  static bool _navigatesToLine(FileViewerContent content) =>
      content is FileViewerSource &&
      content.preview.anchorLine != null &&
      !content.preview.anchorBeyondPreview;

  @override
  void dispose() {
    _vertical
      ..removeListener(_syncGutter)
      ..removeListener(_reportView)
      ..dispose();
    _gutter.dispose();
    _horizontal.dispose();
    _find?.dispose();
    _findFocus.dispose();
    super.dispose();
  }

  /// Opens the search line, or puts it away.
  void _toggleFind() {
    final open = _find;
    setState(() {
      _matches = const FileMatches.none();
      _find = open == null ? TextEditingController() : null;
    });
    if (open == null) {
      _findFocus.requestFocus();
    } else {
      open.dispose();
    }
  }

  /// Finds what the search line says, from where the reader is.
  void _search(String text) {
    // The other faces show parts of the text in an order of their own.
    if (_mode != FileViewMode.source) _showMode(FileViewMode.source);
    final top = _vertical.hasClients && !_wrap && text.isNotEmpty
        ? _vertical.offset ~/ fileSourceLineExtent(context)
        : 0;
    if (_lines.isEmpty) _lines = _preparedText?.split('\n') ?? const [];
    final found = FileMatches.of(_lines, text);
    final rows = FileSourceRows.of(_lines);
    final next = found.all.indexWhere(
      (match) => rows.firstRowOf(match.line) >= top,
    );
    _goTo(found, math.max(0, next));
  }

  void _goTo(FileMatches found, int at) {
    setState(() {
      _matches = FileMatches(
        found.all,
        at: found.all.isEmpty ? 0 : at % found.all.length,
      );
      // As with a link to a line: only unwrapped rows have a known place.
      if (_matches.current != null) _wrap = false;
    });
    WidgetsBinding.instance.addPostFrameCallback((_) => _revealMatch());
  }

  void _revealMatch() {
    final match = _matches.current;
    if (!mounted || match == null || !_vertical.hasClients) return;
    final rows = FileSourceRows.of(_lines);
    var row = rows.firstRowOf(match.line);
    while (rows.endOf(row) <= match.start) {
      row++;
    }
    final extent = fileSourceLineExtent(context);
    final view = _vertical.position;
    final top = row * extent;
    if (top < view.pixels + extent ||
        top > view.pixels + view.viewportDimension - 3 * extent) {
      _vertical.jumpTo(
        (top - view.viewportDimension / 3).clamp(
          view.minScrollExtent,
          view.maxScrollExtent,
        ),
      );
    }
    if (!_horizontal.hasClients) return;
    final side = _horizontal.position;
    final before = TextPainter(
      text: TextSpan(
        text: rows.textOf(row).substring(0, match.start - rows.startOf(row)),
        style: fileSourceCodeStyle(context),
      ),
      textDirection: Directionality.of(context),
      textScaler: MediaQuery.textScalerOf(context),
      maxLines: 1,
    )..layout();
    final left = before.width;
    before.dispose();
    if (left < side.pixels ||
        left > side.pixels + side.viewportDimension - 80) {
      _horizontal.jumpTo(
        (left - side.viewportDimension / 3).clamp(
          side.minScrollExtent,
          side.maxScrollExtent,
        ),
      );
    }
  }

  /// Records the current face and offset for a possible width crossing.
  void _reportView() {
    if (_renderFailed) return;
    final offset = _vertical.hasClients
        ? _vertical.offset
        : (_modeOffsets[_mode] ?? 0.0);
    _modeOffsets[_mode] = offset;
    if (!_explicitMode &&
        !_anchorHandled &&
        widget.content is FileViewerSource &&
        (widget.content as FileViewerSource).preview.anchorLine != null) {
      return;
    }
    widget.onViewChanged?.call((mode: _mode, offset: offset));
  }

  /// Restores a handed-over offset once the body has a viewport.
  ///
  /// Explicit line navigation takes priority over remembered reading position.
  void _scheduleOffsetRestore() {
    if (widget.content is FileViewerSource &&
        (widget.content as FileViewerSource).preview.anchorLine != null) {
      return;
    }
    final view = widget.initialView;
    if (view == null || _restoredOffset) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_vertical.hasClients || _restoredOffset) return;
      if (widget.content is FileViewerSource &&
          (widget.content as FileViewerSource).preview.anchorLine != null) {
        return;
      }
      _restoredOffset = true;
      _vertical.jumpTo(
        view.offset.clamp(
          _vertical.position.minScrollExtent,
          _vertical.position.maxScrollExtent,
        ),
      );
    });
  }

  void _syncGutter() {
    if (!_gutter.hasClients || !_vertical.hasClients) return;
    if (_gutter.offset == _vertical.offset) return;
    _gutter.jumpTo(
      _vertical.offset.clamp(
        _gutter.position.minScrollExtent,
        _gutter.position.maxScrollExtent,
      ),
    );
  }

  /// Centers the mention-carried line once the body has a viewport.
  ///
  /// A location move, not a selection, so it never fights a drag-copy.
  void _scheduleAnchorReveal() {
    if (_revealScheduled) return;
    _revealScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _revealScheduled = false;
      if (!mounted) return;
      final content = widget.content;
      if (content is! FileViewerSource) return;
      final anchor = content.preview.anchorLine;
      if (anchor == null || _anchorHandled) return;
      if (content.preview.anchorBeyondPreview) {
        _anchorHandled = true;
        _restoredOffset = true;
        widget.onAnchorHandled?.call();
        return;
      }
      if (!_vertical.hasClients) return;
      final extent = fileSourceLineExtent(context);
      final viewport = _vertical.position.viewportDimension;
      // A line too long for one row pushes every later line down by its
      // continuation rows, so the target is the anchor's first row.
      final row = anchor <= _lines.length
          ? FileSourceRows.of(_lines).firstRowOf(anchor - 1)
          : anchor - 1;
      final target = row * extent - (viewport - extent) / 2;
      _vertical.jumpTo(
        target.clamp(
          _vertical.position.minScrollExtent,
          _vertical.position.maxScrollExtent,
        ),
      );
      _anchorHandled = true;
      _restoredOffset = true;
      _reportView();
      widget.onAnchorHandled?.call();
    });
  }

  @override
  Widget build(BuildContext context) {
    final tokens = context.tokens;
    final l10n = AppLocalizations.of(context);
    final content = widget.content;
    final descriptor =
        content is FileViewerSource && content.preview.media == null
        ? _resolve(context, tokens, content.preview)
        : null;
    final bar = FileViewerBarScope.of(context);
    if (bar != null) {
      final parts = _barParts(tokens, l10n, content, descriptor);
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) bar.value = parts;
      });
    }
    return Column(
      key: const Key('file-viewer-pane'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        // Chrome is outside the body's SelectionArea entirely, so a drag that
        // starts on source cannot pull a header row in with it.
        SelectionContainer.disabled(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (bar == null)
                LayoutBuilder(
                  builder: (context, constraints) => _header(
                    context,
                    tokens,
                    l10n,
                    content,
                    descriptor,
                    constraints.maxWidth,
                  ),
                ),
              if (_find case final find? when descriptor != null)
                _FindLine(
                  controller: find,
                  focus: _findFocus,
                  matches: _matches,
                  tokens: tokens,
                  onChanged: _search,
                  onStep: (by) => _goTo(_matches, _matches.at + by),
                  onClose: _toggleFind,
                ),
              ..._notices(context, tokens, l10n, content),
            ],
          ),
        ),
        Expanded(child: _body(context, tokens, l10n, content, descriptor)),
      ],
    );
  }

  Widget _header(
    BuildContext context,
    AppTokens tokens,
    AppLocalizations l10n,
    FileViewerContent content,
    FileRendererDescriptor? descriptor,
    double width,
  ) {
    final theme = Theme.of(context);
    final preview = content is FileViewerSource ? content.preview : null;
    final wrappable = descriptor != null && _wraps(descriptor);
    // A resizable panel can be much narrower than the window. Reserve room
    // for the filename and path as well as the fixed-size action buttons.
    final scale = MediaQuery.textScalerOf(context).scale(12) / 12;
    final compact = width < 384 || width < 384 * scale;
    final renderer = preview != null && descriptor != null
        ? _rendererLabel(l10n, descriptor, preview.path)
        : null;
    final size = preview != null && preview.size > 0
        ? formatFileSize(l10n, preview.size)
        : null;
    final path = _MiddleElidedPath(
      path: content.path,
      style: theme.textTheme.labelSmall?.copyWith(
        fontFamily: kMonoFontFamily,
        fontFamilyFallback: kMonoFontFallback,
        color: tokens.textSecondary,
      ),
    );
    return ColoredBox(
      color: tokens.surface,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          SizedBox(
            height: 40,
            child: Row(
              children: [
                const SizedBox(width: 12),
                if (!compact) ...[
                  FileMarkGlyph(
                    color: tokens.textSecondary,
                    foldColor: tokens.surface,
                  ),
                  const SizedBox(width: 8),
                ],
                // The name outranks the owner for space. Sharing the
                // row equally -- which two bare Flexibles do -- spent
                // half of a 420dp pane on a session label and cut
                // `coverage.html` to `cove…`, which is the one thing in
                // this header a reader is actually looking for.
                Flexible(
                  flex: 5,
                  child: Text(
                    content.displayName,
                    key: const Key('file-viewer-name'),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodyMedium?.copyWith(
                      fontWeight: FontWeight.w600,
                      color: tokens.textPrimary,
                    ),
                  ),
                ),
                // Below this the owner yields the row entirely: an
                // ellipsized session label says nothing that a truncated
                // file name does not cost more. The pane is scoped to one
                // session anyway, and the path row still names the file.
                if (!compact && width >= _ownerLabelMinWidth) ...[
                  const SizedBox(width: 8),
                  // The owning session is named once, here, rather than
                  // colour-coded onto every tab.
                  Container(
                    width: 7,
                    height: 7,
                    decoration: BoxDecoration(
                      color: widget.toolColor,
                      shape: BoxShape.circle,
                    ),
                  ),
                  const SizedBox(width: 4),
                  Flexible(
                    flex: 2,
                    child: Text(
                      l10n.fileViewerFromSession(widget.sessionLabel),
                      key: const Key('file-viewer-owner'),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: theme.textTheme.labelSmall?.copyWith(
                        color: tokens.textTertiary,
                      ),
                    ),
                  ),
                ],
                const Spacer(),
                if (descriptor != null && descriptor.modes.length > 1) ...[
                  _ModeToggle(
                    compact: compact,
                    tokens: tokens,
                    mode: _mode,
                    onChanged: _showMode,
                    sourceLabel: l10n.fileViewerModeSource,
                    renderedLabel: l10n.fileViewerModeRendered,
                  ),
                  const SizedBox(width: 8),
                ],
                if (descriptor != null)
                  _HeaderButton(
                    iconKey: const Key('file-viewer-find'),
                    icon: Icons.search,
                    tooltip: l10n.fileFind,
                    selected: _find != null,
                    tokens: tokens,
                    onPressed: _toggleFind,
                  ),
                if (wrappable)
                  _HeaderButton(
                    iconKey: const Key('file-viewer-wrap'),
                    icon: Icons.wrap_text,
                    tooltip: l10n.fileViewerWrap,
                    selected: _wrap,
                    tokens: tokens,
                    onPressed: () => setState(() => _wrap = !_wrap),
                  ),
                ..._fileActions(
                  context,
                  tokens,
                  l10n,
                  content,
                  // Folded only beside the mode toggle: that is the one
                  // header that cannot fit three more buttons on a phone.
                  fold:
                      (compact || width < _inlineActionsMinWidth) &&
                      descriptor != null &&
                      descriptor.modes.length > 1,
                ),
                if (widget.onClose case final close?)
                  _HeaderButton(
                    iconKey: const Key('file-viewer-close'),
                    icon: Icons.close,
                    tooltip: l10n.close,
                    tokens: tokens,
                    onPressed: close,
                  ),
                const SizedBox(width: 8),
              ],
            ),
          ),
          SizedBox(
            height: 28,
            child: Row(
              children: [
                const SizedBox(width: 12),
                Expanded(
                  child: compact
                      ? Tooltip(
                          message: [content.path, ?renderer, ?size].join(' · '),
                          child: path,
                        )
                      : path,
                ),
                if (!compact && renderer != null) ...[
                  const SizedBox(width: 8),
                  MetadataChip(
                    key: const Key('file-viewer-renderer'),
                    label: renderer,
                  ),
                ],
                if (!compact && size != null) ...[
                  const SizedBox(width: 8),
                  MetadataChip(label: size),
                ],
                const SizedBox(width: 8),
                ConstrainedBox(
                  constraints: BoxConstraints(maxWidth: width * 0.45),
                  child: Text(
                    l10n.fileViewerReadOnly,
                    key: const Key('file-viewer-read-only'),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.labelSmall?.copyWith(
                      color: tokens.textTertiary,
                    ),
                  ),
                ),
                const SizedBox(width: 12),
              ],
            ),
          ),
        ],
      ),
    );
  }

  void _showMode(FileViewMode mode) {
    _reportView();
    final offset = _modeOffsets[mode] ?? widget.offsetForMode?.call(mode) ?? 0;
    setState(() {
      _mode = mode;
      _explicitMode = true;
      _renderFailed = false;
    });
    widget.onModeChanged?.call(mode);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      if (_vertical.hasClients && _matches.current == null) {
        _vertical.jumpTo(offset.clamp(0, _vertical.position.maxScrollExtent));
      }
      // HTML owns its scroll inside the document, but its explicit mode must
      // still replace old Source memory.
      _reportView();
    });
  }

  /// What this view puts into the one bar it shares with the session.
  FileViewerBarParts _barParts(
    AppTokens tokens,
    AppLocalizations l10n,
    FileViewerContent content,
    FileRendererDescriptor? descriptor,
  ) {
    final preview = content is FileViewerSource ? content.preview : null;
    final facts = [
      if (preview != null && descriptor != null)
        _rendererLabel(l10n, descriptor, preview.path),
      if (preview != null && preview.size > 0)
        formatFileSize(l10n, preview.size),
      l10n.fileViewerReadOnly,
    ].join(' · ');
    // The bar builds later than this view, so nothing is looked up there.
    final extent = WindowSizeClass.of(context) == WindowSizeClass.compact
        ? const Size(38, 36)
        : const Size.square(32);
    final buttonStyle = IconButton.styleFrom(
      padding: EdgeInsets.zero,
      minimumSize: extent,
      fixedSize: extent,
      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
    );
    return FileViewerBarParts(
      owner: this,
      faces: descriptor != null && descriptor.modes.length > 1
          ? FileFaceSwitch(
              mode: _mode,
              onChanged: _showMode,
              sourceLabel: l10n.fileViewerModeSource,
              renderedLabel: l10n.fileViewerModeRendered,
              table: descriptor.id == tableFileRendererId,
            )
          : null,
      find: descriptor == null
          ? null
          : IconButton(
              key: const Key('file-viewer-find'),
              tooltip: l10n.fileFind,
              isSelected: _find != null,
              onPressed: _toggleFind,
              style: buttonStyle,
              icon: StrokeIcon(
                StrokeGlyph.search,
                color: _find != null ? tokens.accent : tokens.textSecondary,
              ),
            ),
      menu: ({required withFind}) => ActionMenuButton(
        key: const Key('file-viewer-more'),
        tooltip: l10n.fileViewerMoreActions,
        style: buttonStyle,
        icon: StrokeIcon(StrokeGlyph.more, color: tokens.textSecondary),
        heading: MenuHeading(
          title: content.displayName,
          detail: content.path == content.displayName
              ? facts
              : '$facts\n${content.path}',
          detailKey: const Key('file-viewer-facts'),
          detailInPopup: true,
          leading: const StrokeIcon(StrokeGlyph.file),
        ),
        actions: () => [
          if (withFind && descriptor != null)
            MenuAction(
              key: const Key('file-viewer-menu-find'),
              glyph: StrokeGlyph.search,
              label: l10n.fileFind,
              onSelected: _toggleFind,
            ),
          if (descriptor != null && _wraps(descriptor))
            MenuAction(
              key: const Key('file-viewer-menu-wrap'),
              glyph: StrokeGlyph.wrap,
              label: l10n.fileViewerWrap,
              on: _wrap,
              onSelected: () => setState(() => _wrap = !_wrap),
            ),
          ..._menuActions(_actions(l10n, content)),
          if (widget.onClose case final close?)
            MenuAction(
              key: const Key('file-viewer-menu-close'),
              glyph: StrokeGlyph.close,
              label: l10n.close,
              onSelected: close,
            ),
        ],
      ),
    );
  }

  /// Copy, Download and Open with, as far as they apply.
  List<_FileAction> _actions(AppLocalizations l10n, FileViewerContent content) {
    final preview = content is FileViewerSource ? content.preview : null;
    return [
      if (preview != null && preview.media == null)
        (
          key: 'copy',
          icon: Icons.content_copy,
          glyph: StrokeGlyph.copy,
          label: l10n.copyText,
          busy: false,
          run: () => unawaited(_copy(context, preview.text)),
        ),
      // The host decides which states can download (a delivered file too
      // large to preview still downloads); a read in flight or a file that has
      // gone never offers it.
      if (widget.onDownload != null &&
          content is! FileViewerReading &&
          content is! FileViewerGone)
        (
          key: 'download',
          icon: Icons.download_outlined,
          glyph: StrokeGlyph.download,
          label: _downloading ? l10n.sessionArtifactDownloading : l10n.download,
          busy: _downloading,
          run: () {
            if (!_downloading) unawaited(_download());
          },
        ),
      if (widget.onOpenWith != null)
        (
          key: 'open-with',
          icon: Icons.open_in_new,
          glyph: StrokeGlyph.open,
          label: _opening ? l10n.fileMediaLoading : l10n.fileOpenWith,
          busy: _opening,
          run: () {
            if (!_opening) unawaited(_openWith());
          },
        ),
    ];
  }

  List<MenuAction> _menuActions(List<_FileAction> actions) => [
    for (final action in actions)
      MenuAction(
        key: Key('file-viewer-menu-${action.key}'),
        glyph: action.glyph,
        label: action.label,
        onSelected: action.busy ? null : action.run,
      ),
  ];

  /// The actions of a file: inline, or one menu when [fold] is set and at
  /// least two of them apply.
  List<Widget> _fileActions(
    BuildContext context,
    AppTokens tokens,
    AppLocalizations l10n,
    FileViewerContent content, {
    required bool fold,
  }) {
    final actions = _actions(l10n, content);
    if (!fold || actions.length < 2) {
      return [
        for (final action in actions)
          _HeaderButton(
            iconKey: Key('file-viewer-${action.key}'),
            // Copy predates touch sizing and stays compact; the two actions
            // that leave the app are the ones a thumb has to hit on a phone.
            touchTarget: action.key != 'copy',
            icon: action.busy ? Icons.hourglass_top : action.icon,
            tooltip: action.label,
            tokens: tokens,
            onPressed: action.run,
          ),
      ];
    }
    return [
      ActionMenuButton(
        key: const Key('file-viewer-more'),
        tooltip: l10n.fileViewerMoreActions,
        icon: StrokeIcon(
          StrokeGlyph.more,
          size: 16,
          color: tokens.textSecondary,
        ),
        style: IconButton.styleFrom(
          padding: EdgeInsets.zero,
          minimumSize: const Size.square(40),
          maximumSize: const Size.square(40),
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        ),
        heading: MenuHeading(
          title: content.displayName,
          detail: content.path,
          leading: const StrokeIcon(StrokeGlyph.file),
        ),
        actions: () => _menuActions(actions),
      ),
    ];
  }

  /// Host notices, always above the renderer and never renderer-drawn.
  List<Widget> _notices(
    BuildContext context,
    AppTokens tokens,
    AppLocalizations l10n,
    FileViewerContent content,
  ) {
    if (content is! FileViewerSource || content.preview.media != null) {
      return const [];
    }
    final preview = content.preview;
    return [
      if (preview.truncated)
        _Notice(
          noticeKey: const Key('file-viewer-truncated'),
          tokens: tokens,
          // Lines delivered, and nothing more. A byte-capped read carries the
          // file's size but not its line count, and counting would need the
          // bytes that were withheld — so there is no honest "of N" to state.
          message: l10n.fileViewerTruncated(preview.previewedLineCount),
        ),
      if (_renderFailed)
        _Notice(
          noticeKey: const Key('file-viewer-render-failed'),
          tokens: tokens,
          message: l10n.fileViewerRenderedFailed,
        ),
      if (_preparedNotice == FileRenderNotice.highlightingOff)
        _Notice(
          noticeKey: const Key('file-viewer-highlighting-off'),
          tokens: tokens,
          message: l10n.fileViewerHighlightingOff(
            formatFileSize(l10n, preview.size),
          ),
        ),
      if (_preparedNotice == FileRenderNotice.htmlSourceOnly)
        _Notice(
          noticeKey: const Key('file-viewer-html-source-only'),
          tokens: tokens,
          message: l10n.fileViewerHtmlSourceOnly,
          // A dead end on two of six platforms does not serve the reader, and
          // the escape hatch has to be labelled rather than implied.
          action: widget.onOpenExternally == null || preview.truncated
              ? null
              : _HandoffAction(
                  actionKey: const Key('file-viewer-open-in-browser'),
                  tokens: tokens,
                  label: l10n.fileViewerOpenInBrowser,
                  tooltip: l10n.fileViewerOpenInBrowserHint,
                  onPressed: _openInBrowser,
                ),
        ),
      // The existing honest note, preserved: silently landing on line 1 would
      // read as "the mention was wrong" rather than "the read was bounded".
      if (_displayAnchor != null &&
          _displayAnchor! > preview.previewedLineCount)
        _Notice(
          noticeKey: const Key('file-viewer-anchor-beyond'),
          tokens: tokens,
          message: l10n.sessionFilePreviewAnchorBeyond(
            _displayAnchor!,
            preview.previewedLineCount,
          ),
        ),
    ];
  }

  /// Hands this file to the platform browser, and says so if it did not go.
  Future<void> _openInBrowser() async {
    final handoff = widget.onOpenExternally;
    if (handoff == null) return;
    final l10n = AppLocalizations.of(context);
    final messenger = ScaffoldMessenger.maybeOf(context);
    final opened = await handoff();
    if (opened || !mounted) return;
    messenger?.showSnackBar(
      SnackBar(
        key: const Key('file-viewer-open-in-browser-failed'),
        content: Text(l10n.fileViewerOpenInBrowserFailed),
      ),
    );
  }

  Future<void> _download() async {
    setState(() => _downloading = true);
    try {
      await widget.onDownload!.call();
    } finally {
      if (mounted) setState(() => _downloading = false);
    }
  }

  Future<void> _openWith() async {
    final l10n = AppLocalizations.of(context);
    final messenger = ScaffoldMessenger.maybeOf(context);
    setState(() => _opening = true);
    var opened = false;
    try {
      opened = await widget.onOpenWith!.call();
    } on Object {
      /* localized below */
    }
    if (!mounted) return;
    setState(() => _opening = false);
    if (!opened) {
      messenger?.showSnackBar(SnackBar(content: Text(l10n.fileOpenWithFailed)));
    }
  }

  Widget _body(
    BuildContext context,
    AppTokens tokens,
    AppLocalizations l10n,
    FileViewerContent content,
    FileRendererDescriptor? descriptor,
  ) {
    return ColoredBox(
      color: tokens.canvas,
      child: switch (content) {
        FileViewerReading() => _skeleton(context, tokens),
        FileViewerSource(:final preview) when preview.media != null =>
          FileMediaView(
            key: ValueKey(preview.path),
            preview: preview.media!,
            name: preview.displayName,
          ),
        FileViewerSource(:final preview) => descriptor!.build(
          context,
          _request(
            context,
            tokens,
            descriptor,
            preview,
            prepared: _preparedState,
          ),
        ),
        FileViewerGone() => _StatePanel(
          panelKey: const Key('file-viewer-gone'),
          tokens: tokens,
          title: l10n.fileViewerGoneTitle,
          body: l10n.fileViewerGoneBody,
          path: content.path,
          actions: [
            if (widget.onRetry case final retry?)
              (label: l10n.fileViewerTryAgain, onPressed: retry, primary: true),
            if (widget.onBrowseFiles case final browse?)
              (
                label: l10n.fileViewerBrowseFiles,
                onPressed: browse,
                primary: false,
              ),
          ],
        ),
        FileViewerUnsupported(:final typeLabel, :final size) => _StatePanel(
          panelKey: const Key('file-viewer-unsupported'),
          tokens: tokens,
          title: l10n.fileViewerNoPreview,
          body: l10n.fileViewerBinaryBody(
            typeLabel,
            formatFileSize(l10n, size),
          ),
          path: content.path,
          actions: [
            if (widget.onBrowseFiles case final browse?)
              (
                label: l10n.fileViewerBrowseFiles,
                onPressed: browse,
                primary: false,
              ),
          ],
        ),
        FileViewerGateClosed(:final explanation) => _StatePanel(
          panelKey: const Key('file-viewer-gate-closed'),
          tokens: tokens,
          title: l10n.sessionFilesBrowse,
          body: explanation,
          path: content.path,
          actions: const [],
        ),
      },
    );
  }

  /// A gutter-and-line skeleton. Deliberately not a spinner.
  Widget _skeleton(BuildContext context, AppTokens tokens) {
    final extent = fileSourceLineExtent(context);
    return ListView.builder(
      key: const Key('file-viewer-skeleton'),
      physics: const NeverScrollableScrollPhysics(),
      itemExtent: extent,
      padding: const EdgeInsets.only(top: 8),
      itemCount: 24,
      itemBuilder: (context, index) => Row(
        children: [
          SizedBox(
            width: 48,
            child: Align(
              alignment: Alignment.centerRight,
              child: Padding(
                padding: const EdgeInsets.only(right: 12),
                child: Container(
                  width: 14,
                  height: 6,
                  color: tokens.separator,
                ),
              ),
            ),
          ),
          Expanded(
            child: Container(
              height: 6,
              margin: EdgeInsets.only(
                right: 16 + (index % 5) * 48.0,
              ),
              color: tokens.separator,
            ),
          ),
        ],
      ),
    );
  }

  /// The renderer for the file on screen, prepared once per file.
  ///
  /// Resolution and preparation both happen during build rather than in
  /// initState because the pane is handed content by its parent rather than
  /// fetching it, and preparation needs the resolved descriptor.
  FileRendererDescriptor _resolve(
    BuildContext context,
    AppTokens tokens,
    SessionFilePreview preview,
  ) {
    final known = _descriptor;
    if (known != null &&
        _preparedText == preview.text &&
        _preparedKey ==
            '${preview.path}\u0000${known.id}\u0000${preview.truncated}') {
      return known;
    }
    var descriptor = resolveFileRenderer(
      builtInFileRenderers(),
      path: preview.path,
      fallbackId: plainFileRendererId,
      mimeType: preview.mimeType,
    );
    if (descriptor.id == htmlFileRendererId && preview.truncated) {
      descriptor = FileRendererDescriptor(
        id: descriptor.id,
        source: descriptor.source,
        build: descriptor.build,
        prepare: descriptor.prepare,
      );
    }
    if (descriptor.id == codeFileRendererId) {
      descriptor = _structured(preview) ?? descriptor;
    }
    _descriptor = descriptor;
    final key =
        '${preview.path}\u0000${descriptor.id}\u0000${preview.truncated}';
    if (_preparedKey != key || _preparedText != preview.text) {
      _displayAnchor = preview.anchorLine;
      _renderFailed = false;
      _lines = descriptor.id == htmlFileRendererId || preview.text.isEmpty
          ? const []
          : preview.text.split('\n');
      // Explicit source-line navigation wins over a remembered reader mode.
      // Fresh documents prefer their rendered capability when one exists.
      _mode = preview.anchorLine != null
          ? FileViewMode.source
          : widget.initialView?.mode ??
                (descriptor.modes.contains(FileViewMode.rendered)
                    ? FileViewMode.rendered
                    : descriptor.defaultMode);
      if (!descriptor.modes.contains(_mode)) _mode = descriptor.defaultMode;
      final prepared = descriptor.prepare?.call(
        _request(context, tokens, descriptor, preview, prepared: null),
      );
      _preparedKey = key;
      _preparedText = preview.text;
      _preparedState = prepared?.state;
      _preparedNotice = prepared?.notice;
    }
    return descriptor;
  }

  /// How JSON is shown beside its source: a notebook, a tree, or, for the
  /// first part of a document written on one line, laid out lines.
  FileRendererDescriptor? _structured(SessionFilePreview preview) {
    final language = fileLanguageIdFor(preview.path);
    final records = language == 'jsonl';
    if (language != 'json' && !records) return null;
    if (!preview.truncated) {
      if (preview.path.toLowerCase().endsWith('.ipynb')) {
        final cells = readNotebook(preview.text);
        if (cells != null) return notebookFileRenderer(cells);
      }
      final entries = readJsonEntries(preview.text, records: records);
      if (entries != null && entries.isNotEmpty) {
        return jsonTreeFileRenderer(preview.text, entries, records: records);
      }
    }
    return !records && isCompactJson(preview.text)
        ? compactJsonFileRenderer()
        : null;
  }

  FileRenderRequest _request(
    BuildContext context,
    AppTokens tokens,
    FileRendererDescriptor descriptor,
    SessionFilePreview preview, {
    required Object? prepared,
  }) {
    if (_lines.isEmpty &&
        preview.text.isNotEmpty &&
        (_mode == FileViewMode.source || descriptor.id != htmlFileRendererId)) {
      _lines = preview.text.split('\n');
    }
    return FileRenderRequest(
      path: preview.path,
      displayName: preview.displayName,
      mimeType: preview.mimeType,
      languageId: fileLanguageIdFor(preview.path),
      size: preview.size,
      limit: preview.limit,
      truncated: preview.truncated,
      content: TextFileContent(preview.text),
      lines: _lines,
      mode: _mode,
      tokens: tokens,
      locale: Localizations.localeOf(context),
      granted: descriptor.granted,
      surface: FileSourceSurface(
        vertical: _vertical,
        gutter: _gutter,
        horizontal: _horizontal,
        wrap: _wrap && _wraps(descriptor),
        path: preview.path,
        matches: _mode == FileViewMode.source
            ? _matches
            : const FileMatches.none(),
      ),
      prepared: prepared,
      anchorLine:
          _displayAnchor != null &&
              _displayAnchor! <= preview.previewedLineCount
          ? _displayAnchor
          : null,
      anchorColumn: preview.anchorColumn,
      onCopy: (text) => unawaited(_copy(context, text)),
      documentStorage: widget.documentStorage,
      onRenderFailed: ({isCurrent}) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (!mounted ||
              (isCurrent != null && !isCurrent()) ||
              widget.content.path != preview.path ||
              _preparedText != preview.text) {
            return;
          }
          setState(() {
            _renderFailed = true;
            _mode = FileViewMode.source;
          });
        });
        WidgetsBinding.instance.ensureVisualUpdate();
      },
    );
  }

  /// Whether the face on screen may wrap. A rendered document reflows on its
  /// own; JSON and patches are lines and wrap like source.
  bool _wraps(FileRendererDescriptor descriptor) =>
      _mode == FileViewMode.source || descriptor.wrapsRendered;

  /// Names what is rendering the file.
  ///
  /// The source language when the renderer has one, the renderer's own name
  /// otherwise. Language names stay literals; renderer names are localized.
  String _rendererLabel(
    AppLocalizations l10n,
    FileRendererDescriptor descriptor,
    String path,
  ) {
    final language = fileLanguageIdFor(path);
    if (language != null) return language;
    return switch (descriptor.id) {
      markdownFileRendererId => 'Markdown',
      tableFileRendererId =>
        path.toLowerCase().endsWith('.tsv') ? 'TSV' : 'CSV',
      _ => l10n.fileViewerRendererPlain,
    };
  }

  Future<void> _copy(BuildContext context, String text) async {
    final l10n = AppLocalizations.of(context);
    final messenger = ScaffoldMessenger.maybeOf(context);
    await Clipboard.setData(ClipboardData(text: text));
    messenger?.showSnackBar(
      SnackBar(content: Text(l10n.transcriptCodeCopied)),
    );
  }
}

/// The line to search a file with, under the header.
typedef _FileAction = ({
  String key,
  IconData icon,
  StrokeGlyph glyph,
  String label,
  bool busy,
  VoidCallback run,
});

class _FindLine extends StatelessWidget {
  const _FindLine({
    required this.controller,
    required this.focus,
    required this.matches,
    required this.tokens,
    required this.onChanged,
    required this.onStep,
    required this.onClose,
  });

  final TextEditingController controller;
  final FocusNode focus;
  final FileMatches matches;
  final AppTokens tokens;
  final ValueChanged<String> onChanged;
  final ValueChanged<int> onStep;
  final VoidCallback onClose;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final style = Theme.of(context).textTheme.bodySmall;
    final count = matches.all.length;
    return CallbackShortcuts(
      bindings: {
        const SingleActivator(LogicalKeyboardKey.escape): onClose,
        const SingleActivator(LogicalKeyboardKey.enter, shift: true): () {
          if (count > 0) onStep(-1);
        },
      },
      child: Container(
        color: tokens.surface,
        padding: const EdgeInsets.only(left: 12, right: 8),
        height: 40,
        child: Row(
          children: [
            Expanded(
              child: TextField(
                key: const Key('file-find-input'),
                controller: controller,
                focusNode: focus,
                style: style,
                textInputAction: TextInputAction.search,
                decoration: InputDecoration.collapsed(hintText: l10n.fileFind),
                onChanged: onChanged,
                onEditingComplete: () {
                  if (count > 0) onStep(1);
                },
              ),
            ),
            if (controller.text.isNotEmpty)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 8),
                child: Text(
                  count == 0
                      ? l10n.fileFindNone
                      : l10n.fileFindCount(matches.at + 1, count),
                  key: const Key('file-find-count'),
                  style: style?.copyWith(color: tokens.textSecondary),
                ),
              ),
            _HeaderButton(
              iconKey: const Key('file-find-previous'),
              icon: Icons.keyboard_arrow_up,
              tooltip: l10n.fileFindPrevious,
              tokens: tokens,
              onPressed: count == 0 ? null : () => onStep(-1),
            ),
            _HeaderButton(
              iconKey: const Key('file-find-next'),
              icon: Icons.keyboard_arrow_down,
              tooltip: l10n.fileFindNext,
              tokens: tokens,
              onPressed: count == 0 ? null : () => onStep(1),
            ),
            _HeaderButton(
              iconKey: const Key('file-find-close'),
              icon: Icons.close,
              tooltip: l10n.close,
              tokens: tokens,
              onPressed: onClose,
            ),
          ],
        ),
      ),
    );
  }
}

class _Notice extends StatelessWidget {
  const _Notice({
    required this.noticeKey,
    required this.tokens,
    required this.message,
    this.action,
  });

  final Key noticeKey;
  final AppTokens tokens;
  final String message;

  /// What the reader can do about it, when there is something.
  final Widget? action;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Container(
      key: noticeKey,
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      color: tokens.surface2,
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(Icons.info_outline, size: 14, color: tokens.textTertiary),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              message,
              style: theme.textTheme.labelSmall?.copyWith(
                color: tokens.textSecondary,
              ),
            ),
          ),
          if (action case final action?) ...[const SizedBox(width: 8), action],
        ],
      ),
    );
  }
}

/// The labelled way out of a platform limit.
class _HandoffAction extends StatelessWidget {
  const _HandoffAction({
    required this.actionKey,
    required this.tokens,
    required this.label,
    required this.tooltip,
    required this.onPressed,
  });

  final Key actionKey;
  final AppTokens tokens;
  final String label;
  final String tooltip;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Tooltip(
      message: tooltip,
      child: TextButton(
        key: actionKey,
        onPressed: onPressed,
        style: TextButton.styleFrom(
          padding: const EdgeInsets.symmetric(horizontal: 8),
          minimumSize: Size.zero,
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
          foregroundColor: tokens.accent,
          textStyle: theme.textTheme.labelSmall,
        ),
        child: Text(label),
      ),
    );
  }
}

class _HeaderButton extends StatelessWidget {
  const _HeaderButton({
    required this.iconKey,
    required this.icon,
    required this.tooltip,
    required this.tokens,
    required this.onPressed,
    this.selected = false,
    this.touchTarget = false,
  });

  final Key iconKey;
  final IconData icon;
  final String tooltip;
  final AppTokens tokens;

  /// Null while there is nothing to do.
  final VoidCallback? onPressed;
  final bool selected;
  final bool touchTarget;

  @override
  Widget build(BuildContext context) {
    final extent = touchTarget && !WindowSizeClass.of(context).showListDetail
        ? 40.0
        : 28.0;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 2),
      child: IconButton(
        key: iconKey,
        tooltip: tooltip,
        onPressed: onPressed,
        icon: Icon(icon, size: 14),
        isSelected: selected,
        style: IconButton.styleFrom(
          foregroundColor: selected ? tokens.accent : tokens.textSecondary,
          backgroundColor: selected ? tokens.accentSurface : null,
          padding: EdgeInsets.zero,
          minimumSize: Size.square(extent),
          maximumSize: Size.square(extent),
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        ),
      ),
    );
  }
}

/// A path elided in the middle, so the basename never disappears.
///
/// `TextOverflow.ellipsis` clips the tail, which for a path throws away the
/// only part the reader is looking for.
class _MiddleElidedPath extends StatelessWidget {
  const _MiddleElidedPath({required this.path, required this.style});

  final String path;
  final TextStyle? style;

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (context, constraints) {
        final scaler = MediaQuery.textScalerOf(context);
        final direction = Directionality.of(context);
        double widthOf(String value) {
          final painter = TextPainter(
            text: TextSpan(text: value, style: style),
            textDirection: direction,
            textScaler: scaler,
            maxLines: 1,
          )..layout();
          final width = painter.width;
          painter.dispose();
          return width;
        }

        var text = path;
        if (widthOf(text) > constraints.maxWidth) {
          var head = path.length ~/ 2;
          var tail = path.length - head;
          while (head > 1 && tail > 1 && widthOf(text) > constraints.maxWidth) {
            if (head > tail) {
              head--;
            } else {
              tail--;
            }
            text =
                '${path.substring(0, head)}…'
                '${path.substring(path.length - tail)}';
          }
        }
        return Text(
          text,
          key: const Key('file-viewer-path'),
          maxLines: 1,
          style: style,
        );
      },
    );
  }
}

typedef _PanelAction = ({String label, VoidCallback onPressed, bool primary});

class _StatePanel extends StatelessWidget {
  const _StatePanel({
    required this.panelKey,
    required this.tokens,
    required this.title,
    required this.body,
    required this.path,
    required this.actions,
  });

  final Key panelKey;
  final AppTokens tokens;
  final String title;
  final String body;
  final String path;
  final List<_PanelAction> actions;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Center(
      key: panelKey,
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 420),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              FileMarkGlyph(
                color: tokens.textTertiary,
                foldColor: tokens.canvas,
                height: 31,
              ),
              const SizedBox(height: 16),
              Text(
                title,
                textAlign: TextAlign.center,
                style: theme.textTheme.bodyMedium?.copyWith(
                  fontWeight: FontWeight.w600,
                  color: tokens.textPrimary,
                ),
              ),
              const SizedBox(height: 8),
              Text(
                body,
                textAlign: TextAlign.center,
                style: theme.textTheme.bodySmall?.copyWith(
                  color: tokens.textSecondary,
                ),
              ),
              const SizedBox(height: 12),
              CopyableCodeLine(
                text: path,
                copyTooltip: AppLocalizations.of(context).transcriptCodeCopy,
                copiedMessage: AppLocalizations.of(
                  context,
                ).transcriptCodeCopied,
              ),
              if (actions.isNotEmpty) ...[
                const SizedBox(height: 16),
                Wrap(
                  spacing: 8,
                  alignment: WrapAlignment.center,
                  children: [
                    for (final action in actions)
                      action.primary
                          ? FilledButton(
                              onPressed: action.onPressed,
                              child: Text(action.label),
                            )
                          : OutlinedButton(
                              onPressed: action.onPressed,
                              child: Text(action.label),
                            ),
                  ],
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

/// The Source/Rendered switch, shown only when a renderer offers both faces.
///
/// Keep both choices visible even when the labels move into tooltips.
class _ModeToggle extends StatelessWidget {
  const _ModeToggle({
    required this.compact,
    required this.tokens,
    required this.mode,
    required this.onChanged,
    required this.sourceLabel,
    required this.renderedLabel,
  });

  final bool compact;
  final AppTokens tokens;
  final FileViewMode mode;
  final ValueChanged<FileViewMode> onChanged;
  final String sourceLabel;
  final String renderedLabel;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    Widget segment(FileViewMode value, String label, Key key) {
      final selected = value == mode;
      if (compact) {
        return _HeaderButton(
          iconKey: key,
          icon: value == FileViewMode.source
              ? Icons.code
              : Icons.visibility_outlined,
          tooltip: label,
          selected: selected,
          touchTarget: true,
          tokens: tokens,
          onPressed: () {
            if (!selected) onChanged(value);
          },
        );
      }
      return Semantics(
        button: true,
        selected: selected,
        child: InkWell(
          key: key,
          onTap: selected ? null : () => onChanged(value),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
            child: Text(
              label,
              style: theme.textTheme.labelSmall?.copyWith(
                color: selected ? tokens.accent : tokens.textTertiary,
                fontWeight: selected ? FontWeight.w600 : FontWeight.normal,
              ),
            ),
          ),
        ),
      );
    }

    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        segment(
          FileViewMode.source,
          sourceLabel,
          const Key('file-viewer-mode-source'),
        ),
        segment(
          FileViewMode.rendered,
          renderedLabel,
          const Key('file-viewer-mode-rendered'),
        ),
      ],
    );
  }
}
