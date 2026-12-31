import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

/// Taps [label] in the open choice popup, or in an open Material menu.
///
/// The popup builds only the choices that fit, so a later one has to be
/// scrolled to first.
Future<void> tapPickerOption(WidgetTester tester, String label) async {
  final popup = find.byKey(const Key('adaptive-picker-popup'));
  final option = find.descendant(of: popup, matching: find.text(label));
  if (popup.evaluate().isNotEmpty && option.evaluate().isEmpty) {
    await tester.scrollUntilVisible(
      option,
      80,
      scrollable: find
          .descendant(of: popup, matching: find.byType(Scrollable))
          .last,
    );
  }
  await tester.ensureVisible(find.text(label).last);
  await tester.pumpAndSettle();
  await tester.tap(find.text(label).last);
}
