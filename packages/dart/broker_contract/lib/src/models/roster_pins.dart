import 'package:meta/meta.dart';

/// A project directory or an agent's session handle on one server.
@immutable
final class RosterPin {
  /// Pins a directory even when it has no recent sessions.
  const RosterPin.project(this.value) : tool = null;

  /// Pins an agent session.
  const RosterPin.session(String agent, this.value) : tool = agent;

  /// Reads one entry in a mixed pin list.
  factory RosterPin.fromJson(Map<String, dynamic> json) => switch (json) {
    {'kind': 'project', 'path': final String path} => RosterPin.project(path),
    {'kind': 'session', 'tool': final String tool, 'id': final String id} =>
      RosterPin.session(tool, id),
    _ => throw const FormatException('Invalid roster pin'),
  };

  /// Agent for a session, null for a project.
  final String? tool;

  /// Session handle or directory path.
  final String value;

  /// Wire representation shared by the broker and the device store.
  Map<String, dynamic> toJson() => tool == null
      ? {'kind': 'project', 'path': value}
      : {'kind': 'session', 'tool': tool, 'id': value};

  @override
  bool operator ==(Object other) =>
      other is RosterPin && other.tool == tool && other.value == value;

  @override
  int get hashCode => Object.hash(tool, value);
}

/// Ordered pins and the version required to replace them.
final class RosterPins {
  /// Creates a snapshot.
  const RosterPins(this.revision, this.items);

  /// Decodes the broker's current list.
  factory RosterPins.fromJson(Map<String, dynamic> json) =>
      RosterPins(json['revision'] as int, [
        for (final item in json['items'] as List<dynamic>)
          RosterPin.fromJson(item as Map<String, dynamic>),
      ]);

  /// Last accepted write.
  final int revision;

  /// Projects and sessions in user order.
  final List<RosterPin> items;
}
