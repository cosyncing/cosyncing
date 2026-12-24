import 'dart:ui';

import 'package:cosyncing_client/src/design/app_fonts.dart';
import 'package:cosyncing_client/src/design/app_palette.dart';
import 'package:cosyncing_client/src/design/app_theme.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('the first CJK language decides whose letter shapes come first', () {
    const hant = Locale.fromSubtags(languageCode: 'zh', scriptCode: 'Hant');
    for (final (locales, family) in const [
      (<Locale>[], 'Microsoft YaHei UI'),
      ([Locale('en'), Locale('fr')], 'Microsoft YaHei UI'),
      ([Locale('zh', 'CN'), Locale('ja')], 'Microsoft YaHei UI'),
      ([Locale('zh', 'TW')], 'Microsoft JhengHei UI'),
      ([Locale('en'), hant], 'Microsoft JhengHei UI'),
      ([Locale('en'), Locale('ja'), Locale('zh')], 'Yu Gothic UI'),
      ([Locale('ko', 'KR')], 'Malgun Gothic'),
    ]) {
      final fallback = textFontFallback(locales);
      expect(fallback.first, family, reason: '$locales');
      // The others stay behind it, for text in another script.
      expect(fallback.toSet(), textFontFallback(const []).toSet());
    }
  });

  test('every text role names the fallback families', () {
    final families = textFontFallback(const [Locale('ja')]);
    final theme = buildAppTheme(
      kAppPalette.light,
      Brightness.light,
      fontFallback: families,
    );
    for (final style in [
      theme.textTheme.bodyMedium,
      theme.textTheme.titleSmall,
      theme.textTheme.labelSmall,
    ]) {
      expect(style!.fontFamily, 'Lato');
      expect(style.fontFamilyFallback, families);
    }
  });
}
