/// Quoting selected transcript text in the composer.
///
/// Governing doc: `docs/architecture/client-ui.md`.
library;

import 'dart:math' as math;

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';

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

/// Joins the selected pieces under it the way they are laid out, so that text
/// copied or quoted from several paragraphs keeps its line breaks.
///
/// Flutter joins them with nothing in between.
class LaidOutSelectionDelegate extends StaticSelectionContainerDelegate {
  /// The least space above a paragraph. Rows of one list are closer.
  static const double _paragraphGap = 7.5;

  /// The least space between a list marker, or a table cell, and what follows.
  static const double _columnGap = 8;

  @override
  SelectedContent? getSelectedContent() {
    final pieces = <({String text, Matrix4 place, List<Rect> lines})>[];
    for (final selectable in selectables) {
      final text = selectable.getSelectedContent()?.plainText ?? '';
      if (text.isEmpty) continue;
      pieces.add((
        text: text,
        place: selectable.getTransformTo(null),
        lines: selectable.boundingBoxes,
      ));
    }
    if (pieces.isEmpty) return null;

    // A link splits its paragraph into pieces that share one place, with the
    // link's own piece between them. All of that is one run of text.
    final lastAt = {
      for (final (index, piece) in pieces.indexed) piece.place: index,
    };
    var runEnd = 0;
    final joined = StringBuffer(pieces.first.text);
    for (var i = 1; i < pieces.length; i++) {
      final (a, b) = (pieces[i - 1], pieces[i]);
      runEnd = math.max(runEnd, lastAt[a.place]!);
      if (runEnd < i) {
        joined.write(
          _between(
            a.text,
            MatrixUtils.transformRect(a.place, a.lines.last),
            b.text,
            MatrixUtils.transformRect(b.place, b.lines.first),
          ),
        );
      }
      joined.write(b.text);
    }
    return SelectedContent(plainText: joined.toString());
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
}

/// Marks where a message's text starts and ends, up to the
/// [TranscriptSelectionDelegate] that turns it into a blank line. The scroll
/// view between the two joins its rows with nothing and takes no other way.
const String _messageEdge = '\u2029';

/// The selected text of one message row.
class MessageSelectionDelegate extends LaidOutSelectionDelegate {
  @override
  SelectedContent? getSelectedContent() {
    final text = super.getSelectedContent()?.plainText;
    return text == null
        ? null
        : SelectedContent(plainText: '$_messageEdge$text$_messageEdge');
  }
}

/// The selected text of a whole transcript, a blank line between messages.
class TranscriptSelectionDelegate extends LaidOutSelectionDelegate {
  static final RegExp _edges = RegExp('^$_messageEdge+|$_messageEdge+\$');
  static final RegExp _joints = RegExp('$_messageEdge+');

  @override
  SelectedContent? getSelectedContent() {
    final text = super
        .getSelectedContent()
        ?.plainText
        .replaceAll(_edges, '')
        .replaceAll(_joints, '\n\n');
    return text == null || text.isEmpty
        ? null
        : SelectedContent(plainText: text);
  }
}
