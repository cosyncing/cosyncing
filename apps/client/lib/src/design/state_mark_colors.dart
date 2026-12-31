import 'package:flutter/material.dart';

/// A color for the state of a session, on light and on dark.
enum StateMarkColor {
  /// Blue.
  blue(Color(0xFF2563EB), Color(0xFF4C8DFF)),

  /// Green.
  green(Color(0xFF15A04A), Color(0xFF34C96B)),

  /// Violet.
  violet(Color(0xFF7C3AED), Color(0xFFA78BFA)),

  /// Pink.
  pink(Color(0xFFD6247F), Color(0xFFFF5FA8)),

  /// Red.
  red(Color(0xFFDC2626), Color(0xFFFF5A52)),

  /// Orange.
  orange(Color(0xFFDD6B0A), Color(0xFFFF9838)),

  /// Yellow.
  yellow(Color(0xFFC99400), Color(0xFFF2C230)),

  /// Grey.
  grey(Color(0xFF7A7A80), Color(0xFF9B9BA1)),

  /// No mark at all.
  none(null, null);

  const StateMarkColor(this.light, this.dark);

  /// The color on a light background.
  final Color? light;

  /// The color on a dark background.
  final Color? dark;

  /// The color for the theme around [context], or null for [none].
  Color? resolve(BuildContext context) =>
      Theme.of(context).brightness == Brightness.dark ? dark : light;
}

/// The person's color for each state a session can show.
@immutable
class StateMarkColors extends ThemeExtension<StateMarkColors> {
  /// Creates the colors; the defaults are those of the desktop app.
  const StateMarkColors({
    this.working = StateMarkColor.blue,
    this.ready = StateMarkColor.orange,
    this.needsInput = StateMarkColor.red,
  });

  /// Reads persisted choices, each on its own.
  factory StateMarkColors.fromJson(Object? json) {
    StateMarkColor? read(String key) =>
        json is Map ? StateMarkColor.values.asNameMap()[json[key]] : null;
    return const StateMarkColors().copyWith(
      working: read('working'),
      ready: read('ready'),
      needsInput: read('needsInput'),
    );
  }

  /// The colors in force around [context].
  factory StateMarkColors.of(BuildContext context) =>
      Theme.of(context).extension<StateMarkColors>() ?? const StateMarkColors();

  /// A turn is running.
  final StateMarkColor working;

  /// Finished work nobody has looked at.
  final StateMarkColor ready;

  /// The agent waits for an answer.
  final StateMarkColor needsInput;

  /// Encodes the choices for storage.
  Map<String, dynamic> toJson() => {
    'working': working.name,
    'ready': ready.name,
    'needsInput': needsInput.name,
  };

  @override
  StateMarkColors copyWith({
    StateMarkColor? working,
    StateMarkColor? ready,
    StateMarkColor? needsInput,
  }) => StateMarkColors(
    working: working ?? this.working,
    ready: ready ?? this.ready,
    needsInput: needsInput ?? this.needsInput,
  );

  @override
  StateMarkColors lerp(StateMarkColors? other, double t) =>
      t < .5 ? this : other ?? this;

  @override
  bool operator ==(Object other) =>
      other is StateMarkColors &&
      other.working == working &&
      other.ready == ready &&
      other.needsInput == needsInput;

  @override
  int get hashCode => Object.hash(working, ready, needsInput);
}
