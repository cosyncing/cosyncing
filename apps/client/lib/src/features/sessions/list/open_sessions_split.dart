import 'dart:convert';

import 'package:flutter/foundation.dart';

/// Two places for the open tabs, side by side or one above the other.
///
/// Every open session is a tab of one of them. The place in use shows
/// `OpenSessionsState.activeKey`, or Overview; this holds what the other shows.
@immutable
class OpenSessionsSplit {
  /// Creates a split.
  const OpenSessionsSplit({
    required this.second,
    required this.inSecond,
    this.other,
    this.share = .5,
  });

  /// Reads a saved split, or null when [value] is not one.
  static OpenSessionsSplit? fromJsonString(String value) {
    try {
      final json = jsonDecode(value) as Map<String, dynamic>;
      return OpenSessionsSplit(
        second: (json['second'] as List<dynamic>).cast<String>().toSet(),
        inSecond: json['inSecond'] as bool,
        other: json['other'] as String?,
        share: (json['share'] as num).toDouble().clamp(.1, .9),
      );
    } on Object {
      return null;
    }
  }

  /// Keys of the tabs in the second place. All others are in the first.
  final Set<String> second;

  /// Whether the second place was used last.
  final bool inSecond;

  /// The session shown in the place not in use, or null for Overview there.
  final String? other;

  /// The first place's part of the room, between 0 and 1.
  final double share;

  /// The saved form.
  String toJsonString() => jsonEncode(<String, Object?>{
    'second': second.toList(),
    'inSecond': inSecond,
    'other': other,
    'share': share,
  });

  @override
  bool operator ==(Object other) =>
      other is OpenSessionsSplit &&
      setEquals(other.second, second) &&
      other.inSecond == inSecond &&
      other.other == this.other &&
      other.share == share;

  @override
  int get hashCode =>
      Object.hash(Object.hashAllUnordered(second), inSecond, other, share);
}
