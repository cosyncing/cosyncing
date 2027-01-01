import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// How two places for tabs share the room.
enum WorkspaceSplitWay {
  /// Side by side.
  beside,

  /// One above the other.
  below,
}

/// Least width of a place, about a phone's.
const double kSplitLeastWidth = 320;

/// Least height of a place: its tabs, its header, some lines and the message
/// box.
const double kSplitLeastHeight = 280;

/// From this width on two places always stand side by side.
const double kSplitBesideWidth = 800;

/// Room between two places, where the line between them can be moved.
const double kSplitGap = 8;

/// How two places fit [area], or null where only one does: then the one in use
/// is shown and the other is kept. An open [keyboard] takes room, but does not
/// turn two that stand one above the other to stand side by side.
WorkspaceSplitWay? splitWayFor(Size area, {double keyboard = 0}) {
  const least = Size(
    2 * kSplitLeastWidth + kSplitGap,
    2 * kSplitLeastHeight + kSplitGap,
  );
  final height = area.height + keyboard;
  if (area.width >= least.width &&
      (area.width >= kSplitBesideWidth ||
          area.width >= height ||
          height < least.height)) {
    return WorkspaceSplitWay.beside;
  }
  return area.height >= least.height ? WorkspaceSplitWay.below : null;
}

/// Where the tabs and the sheet of each place are.
@immutable
class WorkspaceSplitLayout {
  /// Lays out [area]: one place, or two when [way] is given, the first with
  /// [share] of the room.
  factory WorkspaceSplitLayout({
    required Size area,
    required double stripHeight,
    WorkspaceSplitWay? way,
    double share = .5,
  }) {
    final whole = Offset.zero & area;
    if (way == null) return WorkspaceSplitLayout._(area, stripHeight, whole);
    final across = way == WorkspaceSplitWay.beside;
    final room = (across ? area.width : area.height) - kSplitGap;
    final least = across ? kSplitLeastWidth : kSplitLeastHeight;
    final first = (room * share).clamp(least, room - least).roundToDouble();
    return WorkspaceSplitLayout._(
      area,
      stripHeight,
      across
          ? Rect.fromLTWH(0, 0, first, area.height)
          : Rect.fromLTWH(0, 0, area.width, first),
      way: way,
      second: across
          ? Rect.fromLTRB(first + kSplitGap, 0, area.width, area.height)
          : Rect.fromLTRB(0, first + kSplitGap, area.width, area.height),
    );
  }

  const WorkspaceSplitLayout._(
    this.area,
    this.stripHeight,
    this.first, {
    this.second,
    this.way,
  });

  /// The whole room.
  final Size area;

  /// Height of a row of tabs.
  final double stripHeight;

  /// The first place, or the only one.
  final Rect first;

  /// The second place, if two are shown.
  final Rect? second;

  /// How the two stand.
  final WorkspaceSplitWay? way;

  /// The room the two share, without the gap.
  double get room =>
      (way == WorkspaceSplitWay.below ? area.height : area.width) - kSplitGap;

  /// The first place's part of [room].
  double get share =>
      (way == WorkspaceSplitWay.below ? first.height : first.width) / room;

  /// One of the places.
  Rect place({required bool second}) => second ? this.second! : first;

  /// Its tabs.
  Rect tabs({required bool second}) {
    final place = this.place(second: second);
    return Rect.fromLTWH(place.left, place.top, place.width, stripHeight);
  }

  /// Its sheet.
  Rect sheet({required bool second}) {
    final place = this.place(second: second);
    return Rect.fromLTRB(
      place.left,
      place.top + stripHeight,
      place.right,
      place.bottom,
    );
  }
}

/// How a split opened now would stand, for menus outside the workspace. The
/// workspace writes it as it is laid out; menus read it when they open.
final class WorkspaceSplitRoom {
  /// The current way.
  WorkspaceSplitWay way = WorkspaceSplitWay.beside;
}

/// The one [WorkspaceSplitRoom].
final Provider<WorkspaceSplitRoom> workspaceSplitRoomProvider = Provider(
  (_) => WorkspaceSplitRoom(),
);

/// What opening a session in the other place is called.
String openBesideLabel(AppLocalizations l10n, WorkspaceSplitWay way) =>
    way == WorkspaceSplitWay.beside
    ? l10n.workspaceOpenBeside
    : l10n.workspaceOpenBelow;

/// Opens a session in the other place, from its menu.
MenuAction openBesideAction(
  AppLocalizations l10n,
  WorkspaceSplitWay way,
  VoidCallback act,
) => MenuAction(
  key: const Key('session-menu-beside'),
  glyph: way == WorkspaceSplitWay.beside
      ? StrokeGlyph.split
      : StrokeGlyph.splitBelow,
  label: openBesideLabel(l10n, way),
  onSelected: act,
);
