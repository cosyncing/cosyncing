# `lib/src/design/` — the design system

The single source of visual truth for the app. Feature code never hard-codes a
color, radius, or hue — it asks for a **semantic role** and the palette
resolves it for the active brightness. The app ships one theme in light and
dark, so a color is judged in two places only. The isolation is
deliberate: design code must not depend on feature code.

## Layout

```
lib/src/design/
├── app_tokens.dart        # AppTokens: the semantic token contract (ThemeExtension)
├── app_palette.dart       # kAppPalette: the one theme's light and dark AppTokens
├── app_theme.dart         # buildAppTheme(tokens, brightness, {density}) -> ThemeData
├── ui_scale.dart          # UiTextScale / UiDensity tokens + UiScaleSettings (Appearance)
├── window_size_class.dart # Compact/Medium/Expanded from logical width (layout policy)
├── components.dart        # widget-kit barrel — import this to get the components below
├── components/            # shared token-consuming widgets (the widget kit)
│   ├── status_dot.dart    # StatusDot: colored dot, optional attention ring
│   ├── status_pill.dart   # StatusPill: color-coded status badge (label + semantic color)
│   ├── stroke_icon.dart   # StrokeIcon: the workspace's line-icon family (StrokeGlyph)
│   ├── metadata_chip.dart # MetadataChip: neutral surface-2 chip for quiet metadata
│   ├── section_header.dart# SectionHeader: accent-tinted section title
│   ├── copyable_code_line.dart # selectable, exact-copy command or path
│   ├── command_output_block.dart # bounded monospace command output + dropped-bytes marker
│   ├── selectable_tap_region.dart # selectable text in an activating row
│   └── transcript_box.dart # compact tinted shell for boxed transcript content
└── README.md              # this file
```

`app_palette.dart` is reviewed public source. After changing a value, run
formatting, analysis and the token tests in `test/src/design/`.

## Consuming tokens in a widget

```dart
final t = context.tokens;            // AppTokens for the active brightness
Container(color: t.surface, ...);
Text('Working', style: TextStyle(color: t.statusWorking));
Icon(Icons.circle, color: t.toolColor(session.tool)); // per-tool identity color
```

`context.tokens` (see `app_tokens.dart`) reads the `AppTokens` theme extension
that `buildAppTheme` attaches, so it is non-null anywhere under the app's
`MaterialApp`. Because the lookup is non-null (fail-fast, so a mis-built theme
is caught loudly), a **widget test** that renders a token-consuming surface must
attach the extension to its theme:

```dart
theme: ThemeData(extensions: [kAppPalette.light]),
```

## The component kit (`components.dart`)

Feature code should not re-roll status chips, dots, or section titles — those
patterns diverged (different padding/radius/alpha) and hard-coded `Colors.*`
that froze in dark mode. Import `components.dart` and use the shared widgets:

```dart
import 'package:cosyncing_client/src/design/components.dart';

StatusDot(
  color: t.toolColor(tool),
  ringColor: needsInput ? t.statusNeedsInput : null,
  ringGapColor: needsInput ? t.surface : null,
);
StatusPill(label: 'Connected', color: t.statusWorking);   // severity via a token
StatusPill(label: 'Working', color: t.statusWorking, dense: true); // roster row
StrokeIcon(StrokeGlyph.folder);                           // line icon, 18dp
MetadataChip(label: model, maxWidth: 160);                // quiet neutral chip
SectionHeader('Appearance');                              // accent-tinted title
CopyableCodeLine(                                        // literal command/path
  text: 'cosy pair',
  copyTooltip: l10n.copyCommand,
  copiedMessage: l10n.copyCommandCopied,
);
```

The kit widgets read `AppTokens` for shape (radius, surfaces) but take a
**resolved semantic color** for status — the caller maps its own enum
(`SessionStatus`, connection state, schedule state, …) to a token
(`statusWorking` / `statusNeedsInput` / `statusError` / `statusIdle` / `accent`).
That keeps the design layer free of feature types while every surface reskins
with the theme and reads correctly in dark mode.

A session's status is a `StatusMark`: a dot for working, a filled question mark
for needs input, a dot of another color for finished work nobody has read, a
small ring for idle. In rows and tabs it sits in the corner of the agent's logo
(`MarkedPicture`, `SessionHarnessLogo`), with the label as tooltip and
accessible name; where there is no logo, pass `showLabel`. People choose the
three colors, or none, in Settings (`StateMarkColors`, a theme extension), so
nothing else may depend on them.

Do not add a perpetual animation (a pulsing dot, a looping shimmer): on the web
renderer every animation frame repaints and presents on the main thread, and a few of
them made the whole workspace lag. `StatusDot.pulse` remains for a short-lived
surface only.

A one-line title that can be cut off is a `MarqueeText`. It scrolls to its end
while the mouse is over it or after a short touch hold, and takes no gesture
from the row around it. Text a person must read before acting on it, such as the
choices of a question, wraps instead.

A bottom notice (`SnackBar`) takes its colors from the `snackBarTheme` in
`app_theme.dart`. Do not color one where it is shown; the exception is a failure
on `colorScheme.error`, whose text must then be `onError`.

Navigation, roster, and tab chrome use `StrokeIcon` rather than Material's
filled glyphs, so every icon on those surfaces reads as one set. On the web it
draws each glyph, color, size and pixel ratio from a cached raster: the web
renderer has no raster cache and would otherwise re-stroke every icon on every
frame. Draw new line icons through it rather than a bare `CustomPaint`.

The sidebar, the tab strips and the window behind them are one plane, painted in
`sidebar`. On it, `sidebarFill` is a field or a hovered row, `surfaceHover` a
chosen row and `raised` the open tab. What a person reads lies on the plane as a
`WorkspaceSheet` in `canvas`, with `radiusLg` at its free upper corners.

Everything has round corners: `radiusXs` for marks and inline code, `radiusSm` for
rows, buttons and fields, `radiusMd` for cards, menus and code, `radiusLg` for
sheets, dialogs and the message box, whose edge is `outline`. Text in `textTertiary`
keeps 4.5:1 on `canvas`, `sidebar` and `surface2`; on a darker fill use
`textSecondary`.

## Adding a token

1. Add the field to `AppTokens` (constructor, field, `copyWith`, `lerp`).
2. Set it for light and dark in `app_palette.dart`.
3. Map it into `ColorScheme` in `app_theme.dart` if Material widgets need it.

## Public source of truth

The Dart modules are the source of truth shipped to contributors. This keeps
the build reproducible without depending on internal design notes.

The palette uses near-white and near-black sheets on a neutral grey plane.
Lato is bundled for
consistent typography on native and web clients; its license ships in
`assets/fonts/OFL.txt`.
