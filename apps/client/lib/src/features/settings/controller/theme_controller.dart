import 'package:cosyncing_client/src/features/settings/data/ui_preferences_store.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// The mode used before persistence has loaded or when nothing has been chosen
/// yet: follow the system light/dark setting.
const ThemeMode kDefaultThemeMode = ThemeMode.system;

String _modeToken(ThemeMode mode) => switch (mode) {
  ThemeMode.light => 'light',
  ThemeMode.dark => 'dark',
  ThemeMode.system => 'system',
};

ThemeMode _modeFromToken(String? token) => switch (token) {
  'light' => ThemeMode.light,
  'dark' => ThemeMode.dark,
  _ => kDefaultThemeMode,
};

/// Durable light / dark / follow-system choice.
final themeControllerProvider =
    AsyncNotifierProvider<ThemeController, ThemeMode>(ThemeController.new);

/// Loads and persists the active [ThemeMode].
class ThemeController extends AsyncNotifier<ThemeMode> {
  UiPreferencesStore get _store => ref.read(uiPreferencesStoreProvider);

  @override
  Future<ThemeMode> build() async =>
      _modeFromToken(await _store.getThemeMode());

  /// Sets the light/dark/system mode and persists it.
  Future<void> setMode(ThemeMode mode) async {
    state = AsyncData(mode);
    await _store.setThemeMode(_modeToken(mode));
  }
}
