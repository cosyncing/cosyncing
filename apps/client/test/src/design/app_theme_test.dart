import 'package:cosyncing_client/src/design/app_palette.dart';
import 'package:cosyncing_client/src/design/app_theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  // MaterialApp's Theme notifies every dependent when its data compares
  // unequal, so a theme that is not equal to itself rebuilt the whole app on
  // every rebuild above it — opening, closing or switching a tab.
  group('buildAppTheme', () {
    for (final brightness in Brightness.values) {
      final tokens = kAppPalette.of(brightness);
      test('${brightness.name} equals a rebuild of itself', () {
        expect(
          buildAppTheme(tokens, brightness),
          buildAppTheme(tokens, brightness),
        );
        expect(
          buildAppTheme(tokens, brightness, density: VisualDensity.compact),
          buildAppTheme(tokens, brightness, density: VisualDensity.compact),
        );
      });
    }

    // A track the same color as its fill draws every determinate bar full,
    // which is how a download read as finished from its first byte.
    for (final brightness in Brightness.values) {
      final tokens = kAppPalette.of(brightness);
      testWidgets('${brightness.name} progress track is not its '
          'fill', (tester) async {
        await tester.pumpWidget(
          MaterialApp(
            theme: buildAppTheme(tokens, brightness),
            home: const Scaffold(
              body: LinearProgressIndicator(value: 0.4),
            ),
          ),
        );
        final context = tester.element(find.byType(LinearProgressIndicator));
        final fill = Theme.of(context).colorScheme.primary;
        final track = ProgressIndicatorTheme.of(context).linearTrackColor;
        expect(track, isNotNull);
        expect(track, isNot(fill));
        expect(
          track,
          isNot(Theme.of(context).colorScheme.secondaryContainer),
        );
      });
    }

    test('the scrollbar thumb strengthens while dragged', () {
      const spec = kAppPalette;
      final thumb = buildAppTheme(
        spec.light,
        Brightness.light,
      ).scrollbarTheme.thumbColor!;
      expect(
        thumb.resolve(const {}),
        spec.light.textTertiary.withValues(alpha: 0.3),
      );
      expect(
        thumb.resolve(const {WidgetState.dragged, WidgetState.hovered}),
        spec.light.textTertiary.withValues(alpha: 0.6),
      );
    });
  });
}
