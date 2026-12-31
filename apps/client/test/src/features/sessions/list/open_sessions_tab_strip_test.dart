import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_palette.dart';
import 'package:cosyncing_client/src/design/app_theme.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_tab_strip.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_ref.dart';
import 'package:flutter/gestures.dart' show PointerDeviceKind;
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

SessionRef _ref(
  String tool,
  String id, {
  String title = 'title',
  SessionStatus status = SessionStatus.idle,
}) => SessionRef(
  tool: tool,
  id: id,
  title: title,
  status: status,
);

void main() {
  // The strip labels unnamed tabs through `AppLocalizations` (U3), so its host
  // needs the app's delegates like any other localized surface.
  Widget host(Widget child, {Locale? locale, BrokerProfile? profile}) =>
      ProviderScope(
        overrides: [
          activeBrokerProfileProvider.overrideWith((ref) => profile),
          openSessionsControllerProvider.overrideWith(_EmptyTabs.new),
        ],
        child: MaterialApp(
          localizationsDelegates: AppLocalizations.localizationsDelegates,
          supportedLocales: AppLocalizations.supportedLocales,
          locale: locale,
          theme: buildAppTheme(
            kAppPalette.light,
            Brightness.light,
          ),
          home: Scaffold(body: child),
        ),
      );

  group('OpenSessionsTabStrip', () {
    testWidgets('the Overview icon is a named, tappable button', (
      tester,
    ) async {
      final semantics = tester.ensureSemantics();
      tester.view
        ..physicalSize = const Size(1440, 900)
        ..devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      var overviews = 0;
      await tester.pumpWidget(
        host(
          OpenSessionsTabStrip(
            refs: [_ref('codex', 'a', title: 'Refine session navigation')],
            activeKey: null,
            onSelect: (_) {},
            onClose: (_) {},
            onOverview: () => overviews++,
          ),
        ),
      );
      await tester.pumpAndSettle();

      final tab = find.byKey(const Key('workspace-overview-tab'));
      expect(find.text('Overview'), findsNothing);
      expect(find.byTooltip('Overview'), findsOneWidget);
      expect(tester.getSize(tab), const Size.square(32));
      final node = tester.getSemantics(tab);
      // Its flags once merged into the page around it, which then announced
      // itself as one selected "Overview" button with nothing to tap.
      expect(node.rect.size, tester.getSize(tab));
      expect(
        node,
        isSemantics(
          label: 'Overview',
          isButton: true,
          isSelected: true,
          hasTapAction: true,
        ),
      );
      tester.semantics.tap(find.semantics.byLabel('Overview'));
      expect(overviews, 1);
      semantics.dispose();
    });

    testWidgets('a phone swipe scrolls reorderable tabs without moving them', (
      tester,
    ) async {
      tester.view
        ..physicalSize = const Size(390, 844)
        ..devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final moves = <(int, int)>[];
      await tester.pumpWidget(
        host(
          OpenSessionsTabStrip(
            refs: [
              for (var i = 0; i < 12; i++)
                _ref('codex', '$i', title: 'Session $i'),
            ],
            activeKey: 'codex/0',
            onSelect: (_) {},
            onClose: (_) {},
            onOverview: () {},
            onOpenRoster: () {},
            onReorder: (oldIndex, newIndex) => moves.add((oldIndex, newIndex)),
          ),
        ),
      );
      await tester.pumpAndSettle();
      final position = tester
          .state<ScrollableState>(find.byType(Scrollable).first)
          .position;
      expect(position.maxScrollExtent, greaterThan(0));
      await tester.dragFrom(const Offset(280, 22), const Offset(-130, 0));
      await tester.pumpAndSettle();
      expect(position.pixels, greaterThan(0));
      expect(moves, isEmpty);
    });

    group('two tabs on a phone', () {
      late List<(int, int)> moves;
      late List<String> chosen;
      late List<String> closed;
      final firstTab = find.byKey(const Key('open-session-tab-codex/0'));
      final secondTab = find.byKey(const Key('open-session-tab-codex/1'));

      Future<void> open(WidgetTester tester) async {
        tester.view
          ..physicalSize = const Size(390, 844)
          ..devicePixelRatio = 1;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);
        moves = [];
        chosen = [];
        closed = [];
        await tester.pumpWidget(
          host(
            OpenSessionsTabStrip(
              refs: [
                _ref('codex', '0', title: 'First'),
                _ref('codex', '1', title: 'Second ${'and longer ' * 8}'),
              ],
              activeKey: 'codex/0',
              onSelect: chosen.add,
              onClose: closed.add,
              onReorder: (oldIndex, newIndex) =>
                  moves.add((oldIndex, newIndex)),
            ),
            profile: BrokerProfile(
              id: 'studio',
              displayName: 'Studio',
              baseUri: Uri.parse('http://studio.test:7734'),
              createdAt: DateTime.utc(2026),
            ),
          ),
        );
        await tester.pumpAndSettle();
      }

      for (final kind in [PointerDeviceKind.touch, PointerDeviceKind.mouse]) {
        testWidgets('$kind moves a tab', (tester) async {
          await open(tester);
          final from = tester.getCenter(secondTab);
          final to = tester.getCenter(firstTab);
          final gesture = await tester.startGesture(from, kind: kind);
          if (kind == PointerDeviceKind.touch) {
            await tester.pump(const Duration(milliseconds: 400));
          }
          // Cross the insertion midpoint over real frames. A single teleport
          // beyond the first tab can skip Flutter's intermediate insertion gap.
          for (var frame = 1; frame <= 8; frame++) {
            await gesture.moveTo(Offset.lerp(from, to, frame / 8)!);
            await tester.pump(const Duration(milliseconds: 32));
          }
          // Resting where the tab was carried to does not rename it.
          await tester.pump(const Duration(seconds: 1));
          await gesture.up();
          await tester.pumpAndSettle();
          expect(moves, [(1, 0)]);
          expect(find.byType(AlertDialog), findsNothing);
          expect(closed, isEmpty);
        });
      }

      testWidgets('a longer hold renames, a slow tap only selects', (
        tester,
      ) async {
        await open(tester);
        // One long title leaves room for the other tab.
        expect(tester.getSize(secondTab).width, lessThan(390 / 2));
        var gesture = await tester.startGesture(tester.getCenter(secondTab));
        await tester.pump(const Duration(milliseconds: 600));
        expect(find.byType(AlertDialog), findsNothing);
        await gesture.up();
        await tester.pumpAndSettle();
        expect(chosen, ['codex/1']);

        gesture = await tester.startGesture(tester.getCenter(secondTab));
        await tester.pump(const Duration(milliseconds: 500));
        await tester.pump(const Duration(milliseconds: 500));
        await tester.pump();
        expect(
          find.byKey(const Key('session-rename-dialog-input')),
          findsOneWidget,
        );
        await gesture.up();
        await tester.pumpAndSettle();
        expect(find.byType(AlertDialog), findsOneWidget);
        expect(chosen, ['codex/1']);
        expect(moves, isEmpty);
      });

      testWidgets('a slow press on the close button closes', (tester) async {
        await open(tester);
        final gesture = await tester.startGesture(
          tester.getCenter(
            find.byKey(const Key('open-session-tab-close-codex/1')),
          ),
        );
        await tester.pump(const Duration(milliseconds: 400));
        await gesture.up();
        await tester.pumpAndSettle();
        expect(closed, ['codex/1']);
        expect(chosen, isEmpty);
      });
    });

    testWidgets('keeps a single session visible and closable', (tester) async {
      await tester.pumpWidget(
        host(
          OpenSessionsTabStrip(
            refs: [_ref('claude', 'a')],
            activeKey: 'claude/a',
            onSelect: (_) {},
            onClose: (_) {},
          ),
        ),
      );

      expect(
        find.byKey(const Key('open-session-tab-claude/a')),
        findsOneWidget,
      );
    });

    testWidgets('a tab marks a working session and one that needs input', (
      tester,
    ) async {
      await tester.pumpWidget(
        host(
          OpenSessionsTabStrip(
            refs: [
              _ref('claude', 'a', status: SessionStatus.working),
              _ref('claude', 'b', status: SessionStatus.needsInput),
              _ref('claude', 'c'),
            ],
            activeKey: 'claude/a',
            onSelect: (_) {},
            onClose: (_) {},
          ),
        ),
      );
      await tester.pumpAndSettle();

      Finder marked(String id, String label) => find.descendant(
        of: find.byKey(Key('open-session-tab-claude/$id')),
        matching: find.byTooltip(label),
      );
      expect(marked('a', 'Working'), findsOneWidget);
      expect(marked('b', 'Needs input'), findsOneWidget);
      expect(find.byType(StatusMark), findsNWidgets(2));
    });

    testWidgets('a mouse wheel scrolls the strip horizontally', (tester) async {
      // Narrow viewport plus many tabs, so the strip actually overflows.
      tester.view
        ..physicalSize = const Size(400, 200)
        ..devicePixelRatio = 1;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });

      await tester.pumpWidget(
        host(
          OpenSessionsTabStrip(
            refs: [
              for (var i = 0; i < 12; i++)
                _ref('claude', 'session-$i', title: 'Session number $i'),
            ],
            activeKey: 'claude/session-0',
            onSelect: (_) {},
            onClose: (_) {},
          ),
        ),
      );
      await tester.pumpAndSettle();

      final scrollable = tester.widget<Scrollable>(
        find
            .descendant(
              of: find.byType(OpenSessionsTabStrip),
              matching: find.byType(Scrollable),
            )
            .first,
      );
      final position = scrollable.controller!.position;
      expect(
        position.maxScrollExtent,
        greaterThan(0),
        reason: 'the strip must overflow for the wheel to have anything to do',
      );
      expect(position.pixels, 0);

      // A mouse wheel emits a vertical delta only; the strip should still move.
      final center = tester.getCenter(find.byType(OpenSessionsTabStrip));
      final pointer = TestPointer(1, PointerDeviceKind.mouse);
      tester.binding.handlePointerEvent(pointer.hover(center));
      tester.binding.handlePointerEvent(
        pointer.scroll(const Offset(0, 120)),
      );
      await tester.pumpAndSettle();

      expect(position.pixels, 120);

      // And it clamps at the end rather than running past it.
      tester.binding.handlePointerEvent(
        pointer.scroll(const Offset(0, 100000)),
      );
      await tester.pumpAndSettle();
      expect(position.pixels, position.maxScrollExtent);
    });

    testWidgets('overflowing session tabs have a draggable scrollbar', (
      tester,
    ) async {
      tester.view
        ..physicalSize = const Size(400, 200)
        ..devicePixelRatio = 1;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });

      await tester.pumpWidget(
        host(
          OpenSessionsTabStrip(
            refs: [
              for (var i = 0; i < 12; i++)
                _ref('claude', 'session-$i', title: 'Session number $i'),
            ],
            activeKey: 'claude/session-0',
            onSelect: (_) {},
            onClose: (_) {},
          ),
        ),
      );
      await tester.pumpAndSettle();

      // The scrollbar lives inside the strip: no extra height.
      expect(
        tester.getSize(find.byType(OpenSessionsTabStrip)).height,
        OpenSessionsTabStrip.compactHeight,
      );

      final scrollbar = find.byKey(const Key('open-sessions-tab-scrollbar'));
      expect(scrollbar, findsOneWidget);
      // Overflowing tabs make the track interactive.
      expect(
        find.descendant(
          of: scrollbar,
          matching: find.byType(GestureDetector),
        ),
        findsOneWidget,
      );

      final position = tester
          .widget<Scrollable>(
            find
                .descendant(
                  of: find.byType(OpenSessionsTabStrip),
                  matching: find.byType(Scrollable),
                )
                .first,
          )
          .controller!
          .position;
      expect(position.maxScrollExtent, greaterThan(0));
      expect(position.pixels, 0);

      // Dragging the thumb right scrolls the strip right...
      await tester.drag(scrollbar, const Offset(60, 0));
      await tester.pumpAndSettle();
      expect(position.pixels, greaterThan(0));

      // ...and dragging far left clamps back to the start.
      await tester.drag(scrollbar, const Offset(-4000, 0));
      await tester.pumpAndSettle();
      expect(position.pixels, 0);

      // Tapping the far end of the track jumps toward it.
      final trackRect = tester.getRect(scrollbar);
      await tester.tapAt(
        Offset(trackRect.right - 2, trackRect.bottom - 2),
      );
      await tester.pumpAndSettle();
      expect(position.pixels, position.maxScrollExtent);
    });
  });
}

class _EmptyTabs extends OpenSessionsController {
  @override
  Future<OpenSessionsState> build() async => const OpenSessionsState();
}
