/// Quoting selected transcript text in the composer.
///
/// Governing doc: `docs/architecture/client-ui.md`.
library;

import 'dart:math' as math;

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// [draft] with [text] below it as a Markdown quote, and the caret on the empty
/// line after the quote.
///
/// The quote goes to the end wherever the caret is, so several passages quoted
/// in turn, each with its answer, stay in the order they were picked.
TextEditingValue quoteInDraft(TextEditingValue draft, String text) {
  final lines = text
      .replaceAll(RegExp(r'\r\n?'), '\n')
      .replaceFirst(RegExp(r'^(?:[ \t]*\n)+'), '')
      .trimRight()
      .split('\n');
  if (lines.length == 1 && lines.single.isEmpty) return draft;
  final before = draft.text.trimRight();
  final quoted = [
    if (before.isNotEmpty) '$before\n\n',
    for (final line in lines) line.trim().isEmpty ? '>\n' : '> $line\n',
    '\n',
  ].join();
  return TextEditingValue(
    text: quoted,
    selection: TextSelection.collapsed(offset: quoted.length),
  );
}

/// What each open chat does with a quote from one of its files.
///
/// A file is read beside its chat or over it, and either way outside the part
/// of the page that holds the message.
final sessionQuoteTargetsProvider =
    Provider<Map<SessionDetailKey, ValueChanged<String>>>((ref) => {});

/// Carries one session's quote action down to every selectable surface of its
/// transcript.
class SessionQuoteScope extends InheritedWidget {
  /// Offers [onQuote] to the transcript under [child].
  const SessionQuoteScope({
    required this.onQuote,
    required super.child,
    super.key,
  });

  /// Quotes the text it is given.
  final ValueChanged<String> onQuote;

  /// The menu item that quotes [text], or null where there is no text or no
  /// composer to put it in.
  ///
  /// Reads the scope without depending on it: a menu is built when it opens.
  static ContextMenuButtonItem? menuItem(
    BuildContext context,
    SelectableRegionState selection,
    String? text,
  ) {
    final onQuote = context
        .getInheritedWidgetOfExactType<SessionQuoteScope>()
        ?.onQuote;
    if (onQuote == null || text == null || text.trim().isEmpty) return null;
    return ContextMenuButtonItem(
      label: AppLocalizations.of(context).sessionSelectionQuote,
      onPressed: () {
        selection
          ..hideToolbar()
          ..clearSelection();
        onQuote(text);
      },
    );
  }

  @override
  bool updateShouldNotify(SessionQuoteScope oldWidget) =>
      onQuote != oldWidget.onQuote;
}

/// A [SelectionArea] of its own inside the transcript, such as a command's
/// output, whose menu can quote too.
class QuotableSelectionArea extends StatefulWidget {
  /// Makes [child] selectable and quotable.
  const QuotableSelectionArea({required this.child, super.key});

  /// What can be selected.
  final Widget child;

  @override
  State<QuotableSelectionArea> createState() => _QuotableSelectionAreaState();
}

class _QuotableSelectionAreaState extends State<QuotableSelectionArea> {
  String? _selected;

  @override
  Widget build(BuildContext context) => SelectionArea(
    onSelectionChanged: (content) => _selected = content?.plainText,
    contextMenuBuilder: (_, selection) =>
        AdaptiveTextSelectionToolbar.buttonItems(
          anchors: selection.contextMenuAnchors,
          buttonItems: [
            ...selection.contextMenuButtonItems,
            if (SessionQuoteScope.menuItem(context, selection, _selected)
                case final quote?)
              quote,
          ],
        ),
    child: widget.child,
  );
}

/// Selected text that was drawn from Markdown.
///
/// [plainText], the text Flutter copies, is the Markdown.
class SelectedMarkdown extends SelectedContent {
  /// Creates the selected part of a Markdown text.
  const SelectedMarkdown({
    required this.drawn,
    required String alone,
    required this.joined,
    this.place,
  }) : super(plainText: alone);

  /// Text that reads the same in every form.
  const SelectedMarkdown.plain(String text)
    : drawn = text,
      joined = text,
      place = null,
      super(plainText: text);

  /// The text as it is on screen.
  final String drawn;

  /// The Markdown for a selection that goes on outside this part. It can have
  /// marks that [plainText] leaves out, such as the fence around code.
  final String joined;

  /// The block this comes from, for the text between it and the next one.
  final SelectedMarkdownPlace? place;
}

/// Where a selected block was written: from `start` to `end` of `source`, the
/// text that `owner` draws.
typedef SelectedMarkdownPlace = ({
  Object owner,
  String source,
  int start,
  int end,
});

/// Writes the selected part of one block as Markdown, given the words selected
/// in it and every piece of text it is drawn with, selected or not.
typedef SelectedBlockWriter =
    SelectedMarkdown Function(
      SelectedMarkdown selected,
      List<Selectable> pieces,
    );

/// Marks one block of a Markdown text for the [LaidOutSelectionDelegate] above
/// it.
///
/// Not a selection container of its own. Flutter registers a container with
/// the one around it up to a frame later, so one more level would leave text
/// that was just shown unselectable for longer.
class SelectedBlockScope extends InheritedWidget {
  /// Copies [child] through [write].
  const SelectedBlockScope({
    required this.write,
    required super.child,
    super.key,
  });

  /// Writes what is selected of the block.
  final SelectedBlockWriter write;

  /// The block that [piece] belongs to. A `Text` in a selection area registers
  /// as the state of a [SelectionContainer], which knows its place in the tree.
  static SelectedBlockScope? _around(Selectable piece) => switch (piece) {
    final State<SelectionContainer> text when text.mounted =>
      text.context.getInheritedWidgetOfExactType<SelectedBlockScope>(),
    _ => null,
  };

  /// Read when text is copied, never while building.
  @override
  bool updateShouldNotify(SelectedBlockScope oldWidget) => false;
}

/// Selected text, with the place of its piece and where on screen its first
/// line starts and its last one ends.
typedef _LaidOutText = ({
  SelectedMarkdown content,
  Matrix4 place,
  Rect start,
  Rect end,
});

/// Joins the selected pieces under it the way they are laid out, so that text
/// copied or quoted from several paragraphs keeps its line breaks.
///
/// Flutter joins them with nothing in between.
class LaidOutSelectionDelegate extends StaticSelectionContainerDelegate {
  /// The least space above a paragraph. Rows of one list are closer.
  static const double _paragraphGap = 7.5;

  /// The least space between a list marker, or a table cell, and what follows.
  static const double _columnGap = 8;

  /// The pieces to join, in reading order.
  @protected
  List<Selectable> get pieces => selectables;

  @override
  SelectionResult handleSelectionEdgeUpdate(SelectionEdgeUpdateEvent event) {
    final result = super.handleSelectionEdgeUpdate(event);
    final (start, end) = (currentSelectionStartIndex, currentSelectionEndIndex);
    if (start != -1 && end != -1) {
      // Flutter tells the pieces that it searches for the edge. A fast drag
      // that comes in from below leaves out those it has jumped over.
      for (var i = math.min(start, end); i <= math.max(start, end); i++) {
        ensureChildUpdated(selectables[i]);
      }
    }
    return result;
  }

  @override
  SelectedContent? getSelectedContent() => joinSelected();

  /// The selected pieces as one text, or null when nothing is selected.
  @protected
  SelectedMarkdown? joinSelected() {
    final blocks = <({SelectedBlockScope? scope, List<Selectable> pieces})>[];
    for (final piece in pieces) {
      final scope = SelectedBlockScope._around(piece);
      if (scope != null &&
          blocks.isNotEmpty &&
          identical(blocks.last.scope, scope)) {
        blocks.last.pieces.add(piece);
      } else {
        blocks.add((scope: scope, pieces: [piece]));
      }
    }
    final selected = <_LaidOutText>[];
    for (final (:scope, :pieces) in blocks) {
      final texts = [for (final piece in pieces) ?_laidOut(piece)];
      if (scope == null || texts.isEmpty) {
        selected.addAll(texts);
        continue;
      }
      selected.add((
        content: scope.write(_join(texts), pieces),
        place: texts.first.place,
        start: texts.first.start,
        end: texts.last.end,
      ));
    }
    return selected.isEmpty ? null : _join(selected);
  }

  static _LaidOutText? _laidOut(Selectable piece) {
    final content = _read(piece.getSelectedContent());
    if (content == null) return null;
    final place = piece.getTransformTo(null);
    final lines = piece.boundingBoxes;
    return (
      content: content,
      place: place,
      start: MatrixUtils.transformRect(place, lines.first),
      end: MatrixUtils.transformRect(place, lines.last),
    );
  }

  static SelectedMarkdown _join(List<_LaidOutText> texts) {
    if (texts.length == 1) return texts.single.content;
    // A link splits its paragraph into pieces that share one place, with the
    // link's own piece between them. All of that is one run of text.
    final lastAt = {
      for (final (index, text) in texts.indexed) text.place: index,
    };
    var runEnd = 0;
    final drawn = StringBuffer(texts.first.content.drawn);
    final joined = StringBuffer(texts.first.content.joined);
    for (var i = 1; i < texts.length; i++) {
      final (a, b) = (texts[i - 1], texts[i]);
      runEnd = math.max(runEnd, lastAt[a.place]!);
      if (runEnd < i) {
        final between = _between(
          a.content.drawn,
          a.end,
          b.content.drawn,
          b.start,
        );
        drawn.write(between);
        joined.write(_written(a.content.place, b.content.place) ?? between);
      }
      drawn.write(b.content.drawn);
      joined.write(b.content.joined);
    }
    final markdown = joined.toString();
    return SelectedMarkdown(
      drawn: drawn.toString(),
      alone: markdown,
      joined: markdown,
    );
  }

  static String _between(String a, Rect end, String b, Rect start) {
    final spaced = a.trimRight() != a || b.trimLeft() != b;
    if (start.top < end.bottom - 1) {
      return !spaced && start.left - end.right >= _columnGap ? ' ' : '';
    }
    if (start.top - end.bottom >= _paragraphGap) return '\n\n';
    // Only a link that ends its paragraph follows a space here: it wrapped.
    return spaced ? '' : '\n';
  }

  /// What the source has between two blocks of one text: its own blank lines,
  /// and a divider, which cannot be selected.
  static String? _written(SelectedMarkdownPlace? a, SelectedMarkdownPlace? b) =>
      a != null &&
          b != null &&
          identical(a.owner, b.owner) &&
          a.end <= b.start &&
          b.start <= b.source.length
      ? b.source.substring(a.end, b.start)
      : null;

  /// [content] in its three forms, or null when nothing is selected.
  static SelectedMarkdown? _read(SelectedContent? content) {
    if (content is SelectedMarkdown) return content;
    final messages = [
      for (final message in (content?.plainText ?? '').split(_messageEdge))
        if (message.isNotEmpty) message.split(_formEdge),
    ];
    if (messages.isEmpty) return null;
    if (messages.length == 1) return _fromForms(messages.single);
    final joined = messages.map((forms) => forms.last).join('\n\n');
    return SelectedMarkdown(
      drawn: messages.map((forms) => forms.first).join('\n\n'),
      alone: joined,
      joined: joined,
    );
  }

  static SelectedMarkdown _fromForms(List<String> forms) => forms.length == 3
      ? SelectedMarkdown(drawn: forms[0], alone: forms[1], joined: forms[2])
      : SelectedMarkdown.plain(forms.join());
}

/// Marks where a message's text starts and ends, up to the
/// [TranscriptSelectionDelegate] that turns it into a blank line. The scroll
/// view between the two joins its rows with nothing and takes no other way.
const String _messageEdge = '\u2029';

/// Separates the forms of one message, on the same way: a character that text
/// never has.
const String _formEdge = '\uFDD0';

/// The selected text of one message row.
class MessageSelectionDelegate extends LaidOutSelectionDelegate {
  static final RegExp _edges = RegExp('[$_messageEdge$_formEdge]');

  @override
  SelectedContent? getSelectedContent() {
    final content = joinSelected();
    if (content == null) return null;
    final forms = {content.drawn, content.plainText, content.joined}.length == 1
        ? [content.drawn]
        : [content.drawn, content.plainText, content.joined];
    final text = forms
        .map((form) => form.replaceAll(_edges, '\n'))
        .join(_formEdge);
    return SelectedContent(plainText: '$_messageEdge$text$_messageEdge');
  }
}

/// The selected text of a whole transcript, a blank line between messages.
class TranscriptSelectionDelegate extends LaidOutSelectionDelegate {
  /// The selected text as it is on screen, as of the last time it was read.
  String? get drawnText => _drawnText;
  String? _drawnText;

  @override
  SelectedContent? getSelectedContent() {
    final content = joinSelected();
    _drawnText = content?.drawn;
    return content;
  }
}

/// Copies what is selected in a scrolling Markdown document as Markdown.
class MarkdownDocumentSelection extends StatefulWidget {
  /// Goes around the scroll view [child].
  const MarkdownDocumentSelection({required this.child, super.key});

  /// The scroll view with the document's blocks.
  final Widget child;

  @override
  State<MarkdownDocumentSelection> createState() =>
      _MarkdownDocumentSelectionState();
}

class _MarkdownDocumentSelectionState extends State<MarkdownDocumentSelection> {
  final _delegate = _DocumentSelectionDelegate();

  @override
  void dispose() {
    _delegate.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) =>
      SelectionContainer(delegate: _delegate, child: widget.child);
}

/// Joins the text inside the scroll view under it, which by itself passes all
/// of it on as one run.
class _DocumentSelectionDelegate extends LaidOutSelectionDelegate {
  @override
  List<Selectable> get pieces => [
    for (final selectable in selectables)
      if (selectable case State<SelectionContainer>(
        widget: SelectionContainer(
          delegate: final MultiSelectableSelectionContainerDelegate scroll,
        ),
      ))
        ...scroll.selectables
      else
        selectable,
  ];
}
