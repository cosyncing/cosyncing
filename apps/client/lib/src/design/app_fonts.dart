import 'dart:ui';

/// The generic family every code surface asks for.
///
/// Only Android and Linux resolve it. Pair it with [kMonoFontFallback], which
/// names the real families elsewhere.
const String kMonoFontFamily = 'monospace';

// The app bundles Lato, which has no CJK glyphs. Left unnamed, the platform
// picks a font for each glyph and weight by itself; Windows mixed three
// families inside one Chinese heading. Families are listed by platform:
// Windows, Apple, then Linux. A name the device lacks is skipped.
const List<String> _simplifiedChinese = [
  'Microsoft YaHei UI',
  'PingFang SC',
  'Noto Sans CJK SC',
  'Noto Sans SC',
  'Source Han Sans SC',
  'WenQuanYi Micro Hei',
];
const List<String> _traditionalChinese = [
  'Microsoft JhengHei UI',
  'PingFang TC',
  'Noto Sans CJK TC',
  'Noto Sans TC',
];
const List<String> _japanese = [
  'Yu Gothic UI',
  'Hiragino Sans',
  'Noto Sans CJK JP',
  'Noto Sans JP',
];
const List<String> _korean = [
  'Malgun Gothic',
  'Apple SD Gothic Neo',
  'Noto Sans CJK KR',
  'Noto Sans KR',
];

const List<String> _simplifiedChineseFirst = [
  ..._simplifiedChinese,
  ..._traditionalChinese,
  ..._japanese,
  ..._korean,
];
const List<String> _traditionalChineseFirst = [
  ..._traditionalChinese,
  ..._simplifiedChinese,
  ..._japanese,
  ..._korean,
];
const List<String> _japaneseFirst = [
  ..._japanese,
  ..._simplifiedChinese,
  ..._traditionalChinese,
  ..._korean,
];
const List<String> _koreanFirst = [
  ..._korean,
  ..._simplifiedChinese,
  ..._traditionalChinese,
  ..._japanese,
];

/// Fallback families for prose, for a reader who prefers [locales] in order.
///
/// Chinese, Japanese and Korean share code points but not letter shapes, so
/// the first of those languages in the list decides whose shapes are drawn.
/// Simplified Chinese is used when there is none.
List<String> textFontFallback(Iterable<Locale> locales) {
  for (final locale in locales) {
    switch (locale.languageCode) {
      case 'zh':
        final traditional =
            locale.scriptCode == 'Hant' ||
            (locale.scriptCode == null &&
                const {'TW', 'HK', 'MO'}.contains(locale.countryCode));
        return traditional ? _traditionalChineseFirst : _simplifiedChineseFirst;
      case 'ja':
        return _japaneseFirst;
      case 'ko':
        return _koreanFirst;
    }
  }
  return _simplifiedChineseFirst;
}

/// Fallback families for code: real monospace faces for the platforms without
/// [kMonoFontFamily], then the prose families for CJK text inside code.
const List<String> kMonoFontFallback = [
  'Cascadia Mono',
  'Consolas',
  'Menlo',
  ..._simplifiedChineseFirst,
];
