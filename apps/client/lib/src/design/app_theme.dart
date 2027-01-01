import 'package:cosyncing_client/src/design/app_fonts.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components/stroke_icon.dart';
import 'package:cosyncing_client/src/design/state_mark_colors.dart';
import 'package:flutter/material.dart';

/// Builds a Material [ThemeData] from a semantic [AppTokens] set.
///
/// The [AppTokens] are attached as a theme extension, so feature widgets can
/// read semantic roles via `context.tokens` while Material components inherit a
/// consistent [ColorScheme] derived from the same tokens.
/// Per-tool identity colors, including omp, remain on [AppTokens] because they
/// are feature identities rather than global Material color roles.
///
/// [density] tunes Material component spacing (see the user-facing Density
/// control in Settings → Appearance); it defaults to the platform-adaptive
/// value. [fontFallback] names the families that draw what Lato lacks (see
/// [textFontFallback]). [marks] are the person's colors for session states.
ThemeData buildAppTheme(
  AppTokens t,
  Brightness brightness, {
  VisualDensity? density,
  List<String>? fontFallback,
  StateMarkColors marks = const StateMarkColors(),
}) {
  final isDark = brightness == Brightness.dark;
  final control = RoundedRectangleBorder(
    borderRadius: BorderRadius.circular(t.radiusMd),
  );
  final raised = RoundedRectangleBorder(
    borderRadius: BorderRadius.circular(t.radiusLg),
  );
  final buttonShape = WidgetStatePropertyAll<OutlinedBorder>(control);

  final colorScheme = ColorScheme(
    brightness: brightness,
    primary: t.accent,
    onPrimary: t.accentInk,
    primaryContainer: t.surface2,
    onPrimaryContainer: t.textPrimary,
    secondary: t.accent,
    onSecondary: t.accentInk,
    secondaryContainer: t.accentSurface,
    onSecondaryContainer: t.textPrimary,
    tertiary: t.accent,
    onTertiary: t.accentInk,
    error: t.statusError,
    onError: isDark ? Colors.black : Colors.white,
    errorContainer: t.statusError.withValues(alpha: 0.16),
    onErrorContainer: t.textPrimary,
    surface: t.surface,
    onSurface: t.textPrimary,
    surfaceContainerLowest: t.canvas,
    surfaceContainerLow: t.surface,
    surfaceContainer: t.surface2,
    surfaceContainerHigh: t.surface2,
    surfaceContainerHighest: t.surface2,
    onSurfaceVariant: t.textSecondary,
    outline: t.separator,
    outlineVariant: t.separator,
    shadow: Colors.black,
    scrim: Colors.black,
    inverseSurface: t.textPrimary,
    onInverseSurface: t.surface,
    inversePrimary: t.accent,
  );

  final theme = ThemeData(
    useMaterial3: true,
    fontFamily: 'Lato',
    fontFamilyFallback: fontFallback ?? textFontFallback(const []),
    brightness: brightness,
    colorScheme: colorScheme,
    scaffoldBackgroundColor: t.canvas,
    visualDensity: density ?? VisualDensity.adaptivePlatformDensity,
    extensions: <ThemeExtension<dynamic>>[t, marks],
    appBarTheme: AppBarTheme(
      backgroundColor: t.canvas,
      foregroundColor: t.textPrimary,
      surfaceTintColor: Colors.transparent,
      elevation: 0,
    ),
    // Keep borders off the controls themselves. Focus, errors and selection
    // still have their own foregrounds, state layers and labels.
    inputDecorationTheme: InputDecorationThemeData(
      filled: true,
      fillColor: t.surface2,
      // No line, only the shape its fill is cut to.
      border: UnderlineInputBorder(
        borderSide: BorderSide.none,
        borderRadius: BorderRadius.circular(t.radiusMd),
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: ButtonStyle(
        side: const WidgetStatePropertyAll(BorderSide.none),
        shape: buttonShape,
      ),
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: ButtonStyle(shape: buttonShape),
    ),
    elevatedButtonTheme: ElevatedButtonThemeData(
      style: ButtonStyle(shape: buttonShape),
    ),
    textButtonTheme: TextButtonThemeData(
      style: ButtonStyle(shape: buttonShape),
    ),
    iconButtonTheme: IconButtonThemeData(
      style: ButtonStyle(shape: buttonShape),
    ),
    cardTheme: CardThemeData(shape: raised),
    dialogTheme: DialogThemeData(shape: raised, backgroundColor: t.surface),
    bottomSheetTheme: BottomSheetThemeData(
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(t.radiusLg)),
      ),
    ),
    popupMenuTheme: PopupMenuThemeData(
      color: t.surface,
      shape: control.copyWith(side: BorderSide(color: t.separator)),
    ),
    menuTheme: MenuThemeData(
      style: MenuStyle(
        backgroundColor: WidgetStatePropertyAll(t.surface),
        shape: WidgetStatePropertyAll(
          control.copyWith(side: BorderSide(color: t.separator)),
        ),
      ),
    ),
    // Maps, like the scrollbar's below.
    switchTheme: SwitchThemeData(
      trackColor: WidgetStateProperty<Color?>.fromMap({
        WidgetState.selected & WidgetState.disabled: t.textTertiary,
        WidgetState.selected: t.accent,
        WidgetState.any: t.outline,
      }),
      thumbColor: WidgetStateProperty<Color?>.fromMap({
        WidgetState.selected: t.accentInk,
        WidgetState.disabled: t.surface2,
        WidgetState.any: isDark ? t.textSecondary : t.surface,
      }),
      trackOutlineColor: const WidgetStatePropertyAll(Colors.transparent),
    ),
    segmentedButtonTheme: SegmentedButtonThemeData(
      style: ButtonStyle(
        side: const WidgetStatePropertyAll(BorderSide.none),
        shape: buttonShape,
        backgroundColor: WidgetStateProperty<Color?>.fromMap({
          WidgetState.selected: t.surfaceHover,
          WidgetState.any: t.surface2,
        }),
      ),
    ),
    chipTheme: ChipThemeData(
      side: BorderSide.none,
      backgroundColor: t.surface2,
      shape: control,
    ),
    // A determinate track needs its own color, distinct from the filled bar.
    progressIndicatorTheme: ProgressIndicatorThemeData(
      linearTrackColor: t.separator,
    ),
    scrollbarTheme: ScrollbarThemeData(
      thickness: const WidgetStatePropertyAll(4),
      radius: Radius.circular(t.radiusXs),
      // A map, not `resolveWith`: a closure is a new object on every call, so
      // two themes built from the same tokens never compared equal, and every
      // rebuild above MaterialApp read as a theme change that rebuilt the app.
      thumbColor: WidgetStateProperty<Color?>.fromMap({
        WidgetState.dragged: t.textTertiary.withValues(alpha: 0.6),
        WidgetState.any: t.textTertiary.withValues(alpha: 0.3),
      }),
      trackVisibility: const WidgetStatePropertyAll(false),
    ),
    dividerTheme: DividerThemeData(color: t.separator, space: 1, thickness: 1),
  );
  final textTheme = _untracked(theme.textTheme);
  return theme.copyWith(
    textTheme: textTheme,
    primaryTextTheme: _untracked(theme.primaryTextTheme),
    actionIconTheme: const ActionIconThemeData(
      backButtonIconBuilder: _backIcon,
    ),
    appBarTheme: theme.appBarTheme.copyWith(
      toolbarHeight: 48,
      titleTextStyle: Typography.englishLike2021.titleMedium!
          .merge(textTheme.titleMedium)
          .copyWith(
            fontSize: 17,
            fontWeight: FontWeight.w600,
            color: t.textPrimary,
          ),
    ),
    // Material draws a notice as an inverse bar: white in dark mode, with its
    // button in the accent, which here is the bar's own color. It is a raised
    // plane of the active brightness instead, like a menu.
    snackBarTheme: SnackBarThemeData(
      backgroundColor: t.surface2,
      // Sizes join a theme's text styles only once it is localized, so the
      // notice's style brings the body geometry itself.
      contentTextStyle: Typography.englishLike2021.bodyMedium!
          .merge(textTheme.bodyMedium)
          .copyWith(color: t.textPrimary),
      actionTextColor: t.accent,
      closeIconColor: t.textSecondary,
      shape: control,
    ),
  );
}

/// The arrow of every page that can be left, in the app's own lines. Not a
/// closure: themes compare by their parts.
Widget _backIcon(BuildContext context) =>
    const StrokeIcon(StrokeGlyph.back, size: 20);

/// Material 3's per-role tracking (0.1-0.5 logical pixels) spaces Lato out
/// noticeably at the small sizes this app uses; the reviewed design sets
/// every role at the font's natural spacing.
TextTheme _untracked(TextTheme theme) {
  TextStyle? flat(TextStyle? style) => style?.copyWith(letterSpacing: 0);
  return theme.copyWith(
    displayLarge: flat(theme.displayLarge),
    displayMedium: flat(theme.displayMedium),
    displaySmall: flat(theme.displaySmall),
    headlineLarge: flat(theme.headlineLarge),
    headlineMedium: flat(theme.headlineMedium),
    headlineSmall: flat(theme.headlineSmall),
    titleLarge: flat(theme.titleLarge),
    titleMedium: flat(theme.titleMedium),
    titleSmall: flat(theme.titleSmall),
    bodyLarge: flat(theme.bodyLarge),
    bodyMedium: flat(theme.bodyMedium),
    bodySmall: flat(theme.bodySmall),
    labelLarge: flat(theme.labelLarge),
    labelMedium: flat(theme.labelMedium),
    labelSmall: flat(theme.labelSmall),
  );
}
