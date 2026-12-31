import 'package:flutter/material.dart';

/// Semantic design tokens for the cosyncing client.
///
/// [AppTokens] is the single contract each brightness fills and every widget
/// reads.
/// Feature code asks for a *semantic role* (`context.tokens.surface`,
/// `context.tokens.statusNeedsInput`) rather than a raw hue, so the whole app
/// re-skins by swapping the active [AppTokens] — no feature edits required.
///
/// The light and dark sets live in `app_palette.dart`. See
/// `lib/src/design/README.md`.
@immutable
class AppTokens extends ThemeExtension<AppTokens> {
  /// Creates a semantic token set for one brightness.
  const AppTokens({
    required this.canvas,
    required this.surface,
    required this.surface2,
    required this.surfaceHover,
    required this.sidebar,
    required this.sidebarFill,
    required this.raised,
    required this.separator,
    required this.outline,
    required this.textPrimary,
    required this.textSecondary,
    required this.textTertiary,
    required this.accent,
    required this.accentInk,
    required this.accentSurface,
    required this.inlineCodeFill,
    required this.costInk,
    required this.linkInk,
    required this.markdownHeading,
    required this.markdownMarker,
    required this.statusWorking,
    required this.statusNeedsInput,
    required this.statusIdle,
    required this.statusError,
    required this.toolOpencode,
    required this.toolCodex,
    required this.toolClaude,
    required this.toolPi,
    required this.toolOmp,
    required this.diffAddText,
    required this.diffAddSurface,
    required this.diffRemoveText,
    required this.diffRemoveSurface,
    required this.syntaxKeyword,
    required this.syntaxString,
    required this.syntaxNumber,
    required this.syntaxComment,
    required this.syntaxLiteral,
    required this.syntaxName,
    required this.syntaxType,
    required this.radiusXs,
    required this.radiusSm,
    required this.radiusMd,
    required this.radiusLg,
  });

  /// App background, behind all surfaces.
  final Color canvas;

  /// Primary content plane (cards, rows, rails).
  final Color surface;

  /// Secondary fill (chips, inputs, rail).
  final Color surface2;

  /// Selected-row fill on the [sidebar]: its destinations and sessions.
  final Color surfaceHover;

  /// The plane behind everything else: the workspace sidebar, its drawer and
  /// the tabs. A session lies on it as a sheet of [canvas].
  final Color sidebar;

  /// A search field and a hovered row on the [sidebar].
  final Color sidebarFill;

  /// What lies on the [sidebar] above its rows: the open tab.
  final Color raised;

  /// List/section division — may be a tonal shift rather than a hard border.
  final Color separator;

  /// The edge of a control that shares its fill with what is behind it, such
  /// as the message box.
  final Color outline;

  /// Primary text.
  final Color textPrimary;

  /// Secondary text / metadata.
  final Color textSecondary;

  /// Tertiary text / disabled / placeholder.
  final Color textTertiary;

  /// Brand accent — also focus and active states.
  final Color accent;

  /// High-emphasis foreground drawn on top of [accent].
  final Color accentInk;

  /// [accent] resolved over [surface2] as a low-alpha wash.
  ///
  /// A concrete color per brightness, never runtime alpha math: the right alpha
  /// differs by brightness (a dark theme needs a little more to read as a
  /// tint at all), and a one-off `accent.withValues(...)` in feature code is
  /// exactly what the token rule forbids.
  ///
  /// It is a *surface*, so it carries only text that clears 4.5:1 on it.
  /// [textPrimary] does everywhere; the `syntax*` tokens do not: they
  /// have little headroom over [surface2] left for a wash. Use it behind plain
  /// text, not behind highlighted code.
  final Color accentSurface;

  /// Fill behind an inline code run (and a file link drawn from one) in
  /// rendered markdown.
  ///
  /// Translucent on purpose. Flutter paints a text selection *beneath* the
  /// glyphs and their run backgrounds, so an opaque fill here hid any
  /// selection that crossed the run. Each theme's value composites over
  /// [surface] to exactly [surface2] at alpha 0x40, so an unselected run on
  /// [surface] looks as before and a selection beneath it stays
  /// three-quarters visible. On a [surface2] plane the run now reads one step
  /// darker (lighter in dark themes) instead of disappearing into it.
  final Color inlineCodeFill;

  /// Money figures (usage cost), contrast-verified against [surface].
  ///
  /// Cost sits next to the accent-spending token figure, so it needs its own
  /// ink rather than a second spend of [accent]. The accent has no
  /// hue here, so cost is a plain step in value.
  final Color costInk;

  /// A web or workspace-file link in a transcript or document.
  ///
  /// The accent is the text color itself in this palette, so a link needs its
  /// own ink. Links are not underlined: each fallback font places its own
  /// underline, which steps up and down inside one mixed-script link. A glyph
  /// beside the text marks it without relying on color.
  final Color linkInk;

  /// Heading text in rendered markdown. Headings stay at body size, so color
  /// and weight carry the hierarchy.
  final Color markdownHeading;

  /// List bullets, ordinals and task checkboxes in rendered markdown.
  final Color markdownMarker;

  /// Agent running/active.
  final Color statusWorking;

  /// Agent waiting for the user.
  final Color statusNeedsInput;

  /// Session idle / completed / paused.
  final Color statusIdle;

  /// Failed action or command error.
  final Color statusError;

  /// Stable per-tool identity color: opencode.
  final Color toolOpencode;

  /// Stable per-tool identity color: codex.
  final Color toolCodex;

  /// Stable per-tool identity color: claude.
  final Color toolClaude;

  /// Stable per-tool identity color: pi.
  final Color toolPi;

  /// Stable per-tool identity color: omp.
  final Color toolOmp;

  /// Diff added-line text (green family), contrast-verified per theme.
  final Color diffAddText;

  /// Diff added-line background tint.
  final Color diffAddSurface;

  /// Diff removed-line text (red family), contrast-verified per theme.
  final Color diffRemoveText;

  /// Diff removed-line background tint.
  final Color diffRemoveSurface;

  /// Fenced-code keyword, contrast-verified against [surface2] per theme.
  final Color syntaxKeyword;

  /// Fenced-code string/character literal, contrast-verified per theme.
  final Color syntaxString;

  /// Fenced-code numeric literal, contrast-verified per theme.
  final Color syntaxNumber;

  /// Fenced-code comment, contrast-verified per theme.
  final Color syntaxComment;

  /// Fenced-code built-in literal (`true`/`false`/`null`), contrast-verified
  /// per theme. Deliberately not an error/status hue: a literal is not a
  /// failure signal.
  final Color syntaxLiteral;

  /// Names with a role in code and data files: a key, an attribute, a
  /// function, a variable. Contrast-verified per theme.
  final Color syntaxName;

  /// Types, annotations and section headers in code and data files,
  /// contrast-verified per theme.
  final Color syntaxType;

  /// Corner radius — inline code, badges / status indicators.
  final double radiusXs;

  /// Corner radius — chips / tiny inputs.
  final double radiusSm;

  /// Corner radius — default controls / buttons / rows.
  final double radiusMd;

  /// Corner radius — messages, the message box, cards, sheets / dialogs.
  final double radiusLg;

  /// Resolves a tool's identity color from its wire id (`opencode`, `codex`,
  /// `claude`, `pi`, `omp`); falls back to [textTertiary] for unknown tools.
  Color toolColor(String tool) {
    switch (tool.toLowerCase()) {
      case 'opencode':
        return toolOpencode;
      case 'codex':
        return toolCodex;
      case 'claude':
        return toolClaude;
      case 'pi':
        return toolPi;
      case 'omp':
        return toolOmp;
      default:
        return textTertiary;
    }
  }

  @override
  AppTokens copyWith({
    Color? canvas,
    Color? surface,
    Color? surface2,
    Color? surfaceHover,
    Color? sidebar,
    Color? sidebarFill,
    Color? raised,
    Color? separator,
    Color? outline,
    Color? textPrimary,
    Color? textSecondary,
    Color? textTertiary,
    Color? accent,
    Color? accentInk,
    Color? accentSurface,
    Color? inlineCodeFill,
    Color? costInk,
    Color? linkInk,
    Color? markdownHeading,
    Color? markdownMarker,
    Color? statusWorking,
    Color? statusNeedsInput,
    Color? statusIdle,
    Color? statusError,
    Color? toolOpencode,
    Color? toolCodex,
    Color? toolClaude,
    Color? toolPi,
    Color? toolOmp,
    Color? diffAddText,
    Color? diffAddSurface,
    Color? diffRemoveText,
    Color? diffRemoveSurface,
    Color? syntaxKeyword,
    Color? syntaxString,
    Color? syntaxNumber,
    Color? syntaxComment,
    Color? syntaxLiteral,
    Color? syntaxName,
    Color? syntaxType,
    double? radiusXs,
    double? radiusSm,
    double? radiusMd,
    double? radiusLg,
  }) {
    return AppTokens(
      canvas: canvas ?? this.canvas,
      surface: surface ?? this.surface,
      surface2: surface2 ?? this.surface2,
      surfaceHover: surfaceHover ?? this.surfaceHover,
      sidebar: sidebar ?? this.sidebar,
      sidebarFill: sidebarFill ?? this.sidebarFill,
      raised: raised ?? this.raised,
      separator: separator ?? this.separator,
      outline: outline ?? this.outline,
      textPrimary: textPrimary ?? this.textPrimary,
      textSecondary: textSecondary ?? this.textSecondary,
      textTertiary: textTertiary ?? this.textTertiary,
      accent: accent ?? this.accent,
      accentInk: accentInk ?? this.accentInk,
      accentSurface: accentSurface ?? this.accentSurface,
      inlineCodeFill: inlineCodeFill ?? this.inlineCodeFill,
      costInk: costInk ?? this.costInk,
      linkInk: linkInk ?? this.linkInk,
      markdownHeading: markdownHeading ?? this.markdownHeading,
      markdownMarker: markdownMarker ?? this.markdownMarker,
      statusWorking: statusWorking ?? this.statusWorking,
      statusNeedsInput: statusNeedsInput ?? this.statusNeedsInput,
      statusIdle: statusIdle ?? this.statusIdle,
      statusError: statusError ?? this.statusError,
      toolOpencode: toolOpencode ?? this.toolOpencode,
      toolCodex: toolCodex ?? this.toolCodex,
      toolClaude: toolClaude ?? this.toolClaude,
      toolPi: toolPi ?? this.toolPi,
      toolOmp: toolOmp ?? this.toolOmp,
      diffAddText: diffAddText ?? this.diffAddText,
      diffAddSurface: diffAddSurface ?? this.diffAddSurface,
      diffRemoveText: diffRemoveText ?? this.diffRemoveText,
      diffRemoveSurface: diffRemoveSurface ?? this.diffRemoveSurface,
      syntaxKeyword: syntaxKeyword ?? this.syntaxKeyword,
      syntaxString: syntaxString ?? this.syntaxString,
      syntaxNumber: syntaxNumber ?? this.syntaxNumber,
      syntaxComment: syntaxComment ?? this.syntaxComment,
      syntaxLiteral: syntaxLiteral ?? this.syntaxLiteral,
      syntaxName: syntaxName ?? this.syntaxName,
      syntaxType: syntaxType ?? this.syntaxType,
      radiusXs: radiusXs ?? this.radiusXs,
      radiusSm: radiusSm ?? this.radiusSm,
      radiusMd: radiusMd ?? this.radiusMd,
      radiusLg: radiusLg ?? this.radiusLg,
    );
  }

  @override
  AppTokens lerp(covariant ThemeExtension<AppTokens>? other, double t) {
    if (other is! AppTokens) {
      return this;
    }
    return AppTokens(
      canvas: Color.lerp(canvas, other.canvas, t)!,
      surface: Color.lerp(surface, other.surface, t)!,
      surface2: Color.lerp(surface2, other.surface2, t)!,
      surfaceHover: Color.lerp(surfaceHover, other.surfaceHover, t)!,
      sidebar: Color.lerp(sidebar, other.sidebar, t)!,
      sidebarFill: Color.lerp(sidebarFill, other.sidebarFill, t)!,
      raised: Color.lerp(raised, other.raised, t)!,
      separator: Color.lerp(separator, other.separator, t)!,
      outline: Color.lerp(outline, other.outline, t)!,
      textPrimary: Color.lerp(textPrimary, other.textPrimary, t)!,
      textSecondary: Color.lerp(textSecondary, other.textSecondary, t)!,
      textTertiary: Color.lerp(textTertiary, other.textTertiary, t)!,
      accent: Color.lerp(accent, other.accent, t)!,
      accentInk: Color.lerp(accentInk, other.accentInk, t)!,
      accentSurface: Color.lerp(accentSurface, other.accentSurface, t)!,
      inlineCodeFill: Color.lerp(inlineCodeFill, other.inlineCodeFill, t)!,
      costInk: Color.lerp(costInk, other.costInk, t)!,
      linkInk: Color.lerp(linkInk, other.linkInk, t)!,
      markdownHeading: Color.lerp(markdownHeading, other.markdownHeading, t)!,
      markdownMarker: Color.lerp(markdownMarker, other.markdownMarker, t)!,
      statusWorking: Color.lerp(statusWorking, other.statusWorking, t)!,
      statusNeedsInput: Color.lerp(
        statusNeedsInput,
        other.statusNeedsInput,
        t,
      )!,
      statusIdle: Color.lerp(statusIdle, other.statusIdle, t)!,
      statusError: Color.lerp(statusError, other.statusError, t)!,
      toolOpencode: Color.lerp(toolOpencode, other.toolOpencode, t)!,
      toolCodex: Color.lerp(toolCodex, other.toolCodex, t)!,
      toolClaude: Color.lerp(toolClaude, other.toolClaude, t)!,
      toolPi: Color.lerp(toolPi, other.toolPi, t)!,
      toolOmp: Color.lerp(toolOmp, other.toolOmp, t)!,
      diffAddText: Color.lerp(diffAddText, other.diffAddText, t)!,
      diffAddSurface: Color.lerp(diffAddSurface, other.diffAddSurface, t)!,
      diffRemoveText: Color.lerp(diffRemoveText, other.diffRemoveText, t)!,
      diffRemoveSurface: Color.lerp(
        diffRemoveSurface,
        other.diffRemoveSurface,
        t,
      )!,
      syntaxKeyword: Color.lerp(syntaxKeyword, other.syntaxKeyword, t)!,
      syntaxString: Color.lerp(syntaxString, other.syntaxString, t)!,
      syntaxNumber: Color.lerp(syntaxNumber, other.syntaxNumber, t)!,
      syntaxComment: Color.lerp(syntaxComment, other.syntaxComment, t)!,
      syntaxLiteral: Color.lerp(syntaxLiteral, other.syntaxLiteral, t)!,
      syntaxName: Color.lerp(syntaxName, other.syntaxName, t)!,
      syntaxType: Color.lerp(syntaxType, other.syntaxType, t)!,
      radiusXs: _lerpDouble(radiusXs, other.radiusXs, t),
      radiusSm: _lerpDouble(radiusSm, other.radiusSm, t),
      radiusMd: _lerpDouble(radiusMd, other.radiusMd, t),
      radiusLg: _lerpDouble(radiusLg, other.radiusLg, t),
    );
  }

  static double _lerpDouble(double a, double b, double t) => a + (b - a) * t;
}

/// Ergonomic access to the active [AppTokens] from any [BuildContext].
///
/// `context.tokens` reads the active [AppTokens]. Every app theme attaches one
/// via `buildAppTheme`, so it is non-null under the app's MaterialApp.
extension AppTokensContext on BuildContext {
  /// The active semantic tokens for the current theme + brightness.
  AppTokens get tokens => Theme.of(this).extension<AppTokens>()!;
}
