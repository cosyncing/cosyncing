/// Finds the address or file name under the pointer in any drawn text.
///
/// Governing doc: `docs/architecture/client-ui.md`.
library;

import 'package:cosyncing_client/src/features/sessions/transcript/file_reference.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/transcript_file_resolution.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/rendering.dart';

/// A web address or a file named in a text. Exactly one of them is set.
typedef TranscriptPlace = ({SessionFileReference? file, Uri? address});

/// The place that the text hit at [position] names there, or null.
TranscriptPlace? transcriptPlaceUnder(HitTestResult hits, Offset position) {
  for (final hit in hits.path) {
    if (hit.target case final RenderParagraph paragraph) {
      final local = paragraph.globalToLocal(position);
      final text = paragraph.text.toPlainText(includeSemanticsLabels: false);
      final at = paragraph.getPositionForOffset(local).offset;
      final found = placeInText(text, at);
      if (found == null) return null;
      // Beside a line, the nearest character is not under the pointer.
      final boxes = paragraph.getBoxesForSelection(
        TextSelection(baseOffset: found.start, extentOffset: found.end),
      );
      return boxes.any((box) => box.toRect().contains(local))
          ? found.place
          : null;
    }
  }
  return null;
}

/// An address without the full stop or bracket that ends its sentence.
final RegExp _address = RegExp(
  r'''https?://[^\s<>"'`]*[^\s<>"'`.,:;!?)\]}，。；：、）」]''',
  caseSensitive: false,
);

/// What a file name in running text does not contain. An object drawn within
/// the text, such as a link, stands for one character.
final RegExp _edge = RegExp(
  '''[\\s"'`<>|*?()\\[\\]{},;=，。；：、（）「」\uFFFC]''',
);

final RegExp _space = RegExp(r'\s');

/// Search results continue with the line they found: `lib/main.dart:12:void`.
final RegExp _foundLine = RegExp(
  r'^((?:[a-z]:)?[^:]+:\d+(?::\d+)?):',
  caseSensitive: false,
);

/// The place named around offset [at] of [text], and where it stands.
@visibleForTesting
({TranscriptPlace place, int start, int end})? placeInText(
  String text,
  int at,
) {
  (int, int) wordAround(RegExp edge) {
    var start = at;
    var end = at;
    while (start > 0 && at - start < 4096 && !edge.hasMatch(text[start - 1])) {
      start--;
    }
    while (end < text.length && end - at < 4096 && !edge.hasMatch(text[end])) {
      end++;
    }
    return (start, end);
  }

  var (start, end) = wordAround(_space);
  for (final match in _address.allMatches(text.substring(start, end))) {
    final (from, to) = (start + match.start, start + match.end);
    if (from > at || at > to) continue;
    final address = Uri.tryParse(match[0]!);
    if (address == null) continue;
    return (place: (file: null, address: address), start: from, end: to);
  }
  (start, end) = wordAround(_edge);
  while (end > start && '.:!'.contains(text[end - 1])) {
    end--;
  }
  final line = _foundLine.firstMatch(text.substring(start, end))?.group(1);
  if (line != null) end = start + line.length;
  final file = transcriptFileReference(text.substring(start, end));
  return file == null
      ? null
      : (place: (file: file, address: null), start: start, end: end);
}
