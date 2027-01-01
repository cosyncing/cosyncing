import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/ui_scale.dart';
import 'package:cosyncing_client/src/features/settings/controller/locale_controller.dart';
import 'package:cosyncing_client/src/features/settings/controller/theme_controller.dart';
import 'package:cosyncing_client/src/features/settings/controller/ui_scale_controller.dart';
import 'package:cosyncing_client/src/features/settings/view/settings_common.dart';
import 'package:cosyncing_client/src/platform/android/android_full_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Settings → Appearance, reachable on its own at its published route. The
/// same section heads Settings → Display.
class AppearanceSettingsPage extends StatelessWidget {
  /// Creates the appearance settings screen.
  const AppearanceSettingsPage({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(AppLocalizations.of(context).appearanceTitle)),
      body: const SettingsPageBody(children: [AppearanceSettingsSection()]),
    );
  }
}

/// Light or dark, text size, density and language: one select each.
class AppearanceSettingsSection extends ConsumerWidget {
  /// Creates the appearance section.
  const AppearanceSettingsSection({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final themeMode =
        ref.watch(themeControllerProvider).valueOrNull ?? kDefaultThemeMode;
    final locale = ref.watch(localeControllerProvider).valueOrNull;
    final activeLanguage = locale?.languageCode ?? _systemLanguageValue;
    final uiScale =
        ref.watch(uiScaleControllerProvider).valueOrNull ??
        kDefaultUiScaleSettings;

    return SettingsSection(
      title: l10n.appearanceTitle,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SettingsRow(
            stackTrailing: true,
            title: Text(l10n.themeModeLabel),
            trailing: SettingsSelect<ThemeMode>(
              key: const Key('appearance-theme-mode'),
              value: themeMode,
              options: [
                SettingsSelectOption(
                  value: ThemeMode.system,
                  label: l10n.themeModeSystem,
                ),
                SettingsSelectOption(
                  value: ThemeMode.light,
                  label: l10n.themeModeLight,
                ),
                SettingsSelectOption(
                  value: ThemeMode.dark,
                  label: l10n.themeModeDark,
                ),
              ],
              onChanged: (mode) =>
                  ref.read(themeControllerProvider.notifier).setMode(mode),
            ),
          ),
          SettingsRow(
            stackTrailing: true,
            title: Text(l10n.textSizeLabel),
            trailing: SettingsSelect<UiTextScale>(
              key: const Key('appearance-text-scale'),
              value: uiScale.textScale,
              options: [
                for (final scale in UiTextScale.values)
                  SettingsSelectOption(
                    value: scale,
                    label: _textScaleLabel(l10n, scale),
                  ),
              ],
              onChanged: (scale) => ref
                  .read(uiScaleControllerProvider.notifier)
                  .setTextScale(scale),
            ),
          ),
          SettingsRow(
            stackTrailing: true,
            title: Text(l10n.densityLabel),
            trailing: SettingsSelect<UiDensity>(
              key: const Key('appearance-density'),
              value: uiScale.density,
              options: [
                SettingsSelectOption(
                  value: UiDensity.compact,
                  label: l10n.densityCompact,
                ),
                SettingsSelectOption(
                  value: UiDensity.comfortable,
                  label: l10n.densityComfortable,
                ),
                SettingsSelectOption(
                  value: UiDensity.spacious,
                  label: l10n.densitySpacious,
                ),
              ],
              onChanged: (density) => ref
                  .read(uiScaleControllerProvider.notifier)
                  .setDensity(density),
            ),
          ),
          SettingsRow(
            stackTrailing: true,
            title: Text(l10n.languageLabel),
            trailing: SettingsSelect<String>(
              key: const Key('appearance-language'),
              value: activeLanguage,
              options: [
                SettingsSelectOption(
                  value: _systemLanguageValue,
                  label: l10n.languageSystem,
                ),
                // Driven by `kSupportedLocales` so adding a locale changes one
                // loop input rather than duplicating an option. `_languageName`
                // owns the corresponding native-language label.
                for (final locale in kSupportedLocales)
                  SettingsSelectOption(
                    value: locale.languageCode,
                    label: _languageName(l10n, locale.languageCode),
                  ),
              ],
              onChanged: (code) => ref
                  .read(localeControllerProvider.notifier)
                  .setLocale(
                    code == _systemLanguageValue
                        ? null
                        : kSupportedLocales.firstWhere(
                            (locale) => locale.languageCode == code,
                          ),
                  ),
            ),
          ),
          if (androidFullScreenSupported)
            SettingsSwitchRow(
              tileKey: const Key('appearance-full-screen'),
              title: l10n.fullScreenLabel,
              subtitle: l10n.fullScreenHint,
              value:
                  ref.watch(androidFullScreenControllerProvider).valueOrNull ??
                  false,
              onChanged: (enabled) => ref
                  .read(androidFullScreenControllerProvider.notifier)
                  .setEnabled(enabled: enabled),
            ),
        ],
      ),
    );
  }
}

const String _systemLanguageValue = 'system';

String _textScaleLabel(AppLocalizations l10n, UiTextScale scale) =>
    switch (scale) {
      UiTextScale.system => l10n.textSizeSystem,
      UiTextScale.small => l10n.textSizeSmall,
      UiTextScale.standard => l10n.textSizeStandard,
      UiTextScale.large => l10n.textSizeLarge,
      UiTextScale.extraLarge => l10n.textSizeExtraLarge,
    };

/// The name of [languageCode], written in that language.
///
/// Every registered locale should appear here. The raw-code fallback keeps
/// Settings usable if registration and localization temporarily drift; tests
/// should catch that drift before release.
String _languageName(AppLocalizations l10n, String languageCode) =>
    switch (languageCode) {
      'en' => l10n.languageEnglish,
      'zh' => l10n.languageChinese,
      'ja' => l10n.languageJapanese,
      'ko' => l10n.languageKorean,
      'es' => l10n.languageSpanish,
      _ => languageCode,
    };
