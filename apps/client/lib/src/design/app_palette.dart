import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:flutter/material.dart';

/// The app's palette: one token set for each brightness.
@immutable
class AppPalette {
  /// Creates a palette from its two token sets.
  const AppPalette({required this.light, required this.dark});

  /// Light-mode tokens.
  final AppTokens light;

  /// Dark-mode tokens.
  final AppTokens dark;

  /// The token set for [brightness].
  AppTokens of(Brightness brightness) =>
      brightness == Brightness.dark ? dark : light;
}

/// The one theme the app ships: near-white and near-black sheets on a grey
/// plane, with round corners. Inside a sheet, type weight and spacing separate
/// things rather than borders, shadows or color.
const AppPalette kAppPalette = AppPalette(
  light: AppTokens(
    canvas: Color(0xFFFCFCFC),
    surface: Color(0xFFFFFFFF),
    surface2: Color(0xFFF0F0F0),
    surfaceHover: Color(0xFFDFDFE2),
    sidebar: Color(0xFFF1F1F3),
    sidebarFill: Color(0xFFE6E6E9),
    raised: Color(0xFFFFFFFF),
    separator: Color(0xFFEAEAEA),
    outline: Color(0xFFDCDCDC),
    textPrimary: Color(0xFF000000),
    textSecondary: Color(0xFF5C5C60),
    textTertiary: Color(0xFF6B6B71),
    accent: Color(0xFF000000),
    accentInk: Color(0xFFFFFFFF),
    accentSurface: Color(0xFFDDDDDD),
    inlineCodeFill: Color(0x40C3C3C3),
    costInk: Color(0xFF525252),
    linkInk: Color(0xFF1D4ED8),
    markdownHeading: Color(0xFFA34E00),
    markdownMarker: Color(0xFF0C6B64),
    statusWorking: Color(0xFF2563EB),
    statusNeedsInput: Color(0xFFB44409),
    statusIdle: Color(0xFF737373),
    statusError: Color(0xFFDC2626),
    toolOpencode: Color(0xFF059669),
    toolCodex: Color(0xFF7C3AED),
    toolClaude: Color(0xFFDB2777),
    toolPi: Color(0xFF0284C7),
    toolOmp: Color(0xFFC2410C),
    diffAddText: Color(0xFF166534),
    diffAddSurface: Color(0xFFE6F4EA),
    diffRemoveText: Color(0xFFB91C1C),
    diffRemoveSurface: Color(0xFFFBE9E9),
    syntaxKeyword: Color(0xFF6D28D9),
    syntaxString: Color(0xFF047857),
    syntaxNumber: Color(0xFFBE185D),
    syntaxComment: Color(0xFF666666),
    syntaxLiteral: Color(0xFFA34E00),
    syntaxName: Color(0xFF1D4ED8),
    syntaxType: Color(0xFF0E7490),
    radiusXs: 4,
    radiusSm: 6,
    radiusMd: 8,
    radiusLg: 14,
  ),
  dark: AppTokens(
    canvas: Color(0xFF0A0A0A),
    surface: Color(0xFF141414),
    surface2: Color(0xFF1C1C1D),
    surfaceHover: Color(0xFF29292C),
    sidebar: Color(0xFF101012),
    sidebarFill: Color(0xFF1D1D20),
    raised: Color(0xFF262629),
    separator: Color(0xFF262626),
    outline: Color(0xFF333333),
    textPrimary: Color(0xFFFFFFFF),
    textSecondary: Color(0xFFA3A3A3),
    textTertiary: Color(0xFF8A8A8A),
    accent: Color(0xFFFFFFFF),
    accentInk: Color(0xFF0A0A0A),
    accentSurface: Color(0xFF383838),
    inlineCodeFill: Color(0x40343438),
    costInk: Color(0xFFD4D4D4),
    linkInk: Color(0xFF60A5FA),
    markdownHeading: Color(0xFFF0A048),
    markdownMarker: Color(0xFF4FD1C5),
    statusWorking: Color(0xFF3B82F6),
    statusNeedsInput: Color(0xFFF97316),
    statusIdle: Color(0xFFA3A3A3),
    statusError: Color(0xFFEF4444),
    toolOpencode: Color(0xFF34D399),
    toolCodex: Color(0xFFA78BFA),
    toolClaude: Color(0xFFF472B6),
    toolPi: Color(0xFF38BDF8),
    toolOmp: Color(0xFFFB923C),
    diffAddText: Color(0xFF6EE7A8),
    diffAddSurface: Color(0xFF13251B),
    diffRemoveText: Color(0xFFF7A3A3),
    diffRemoveSurface: Color(0xFF2A1618),
    syntaxKeyword: Color(0xFFA78BFA),
    syntaxString: Color(0xFF34D399),
    syntaxNumber: Color(0xFFF472B6),
    syntaxComment: Color(0xFFA3A3A3),
    syntaxLiteral: Color(0xFFF0A048),
    syntaxName: Color(0xFF60A5FA),
    syntaxType: Color(0xFF22D3EE),
    radiusXs: 4,
    radiusSm: 6,
    radiusMd: 8,
    radiusLg: 14,
  ),
);
