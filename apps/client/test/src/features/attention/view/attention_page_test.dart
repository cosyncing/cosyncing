import 'package:broker_client/broker_client.dart';
import 'package:broker_client_flutter/broker_client_flutter.dart';
import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_palette.dart';
import 'package:cosyncing_client/src/design/app_theme.dart';
import 'package:cosyncing_client/src/design/ui_scale.dart';
import 'package:cosyncing_client/src/features/attention/controller/attention_inbox_controller.dart';
import 'package:cosyncing_client/src/features/attention/data/attention_badge_seen_store.dart';
import 'package:cosyncing_client/src/features/attention/data/attention_repository.dart';
import 'package:cosyncing_client/src/features/attention/model/attention_inbox.dart';
import 'package:cosyncing_client/src/features/attention/view/attention_page.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_notification_hooks.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:drift/native.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('uses Notifications naming in English and Chinese', (
    tester,
  ) async {
    Future<void> pump(Locale locale) async {
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            attentionInboxProvider.overrideWith(
              (_) async => AttentionInboxSections.fromEntries(const []),
            ),
            attentionBadgeSeenStoreProvider.overrideWithValue(
              _MemoryBadgeSeenStore(),
            ),
          ],
          child: _localizedApp(const AttentionPage(), locale: locale),
        ),
      );
      await tester.pumpAndSettle();
    }

    await pump(const Locale('en'));
    expect(find.widgetWithText(AppBar, 'Notifications'), findsOneWidget);
    expect(find.text('Attention'), findsNothing);

    await pump(const Locale('zh'));
    expect(find.widgetWithText(AppBar, '通知'), findsOneWidget);
  });

  testWidgets('empty and failure explanations remain selectable', (
    tester,
  ) async {
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          attentionInboxProvider.overrideWith(
            (_) async => AttentionInboxSections.fromEntries(const []),
          ),
          attentionBadgeSeenStoreProvider.overrideWithValue(
            _MemoryBadgeSeenStore(),
          ),
        ],
        child: _localizedApp(const AttentionPage()),
      ),
    );
    await tester.pumpAndSettle();

    final emptyBody = find.text(
      'Action requests, background run results, runtime updates, quota '
      'warnings, and server health notices appear here.',
    );
    expect(emptyBody, findsOneWidget);
    expect(
      find.ancestor(of: emptyBody, matching: find.byType(SelectionArea)),
      findsWidgets,
    );
  });

  testWidgets('S2 presentation evidence covers locale theme and density', (
    tester,
  ) async {
    tester.view
      ..physicalSize = const Size(720, 520)
      ..devicePixelRatio = 1;
    addTearDown(() {
      tester.view
        ..resetPhysicalSize()
        ..resetDevicePixelRatio();
    });
    const spec = kAppPalette;
    final cases =
        <
          ({
            String name,
            Locale locale,
            Brightness brightness,
            UiDensity density,
          })
        >[
          (
            name: 'notifications_light_compact_en',
            locale: const Locale('en'),
            brightness: Brightness.light,
            density: UiDensity.compact,
          ),
          (
            name: 'notifications_dark_compact_zh',
            locale: const Locale('zh'),
            brightness: Brightness.dark,
            density: UiDensity.compact,
          ),
          (
            name: 'notifications_light_roomy_zh',
            locale: const Locale('zh'),
            brightness: Brightness.light,
            density: UiDensity.spacious,
          ),
          (
            name: 'notifications_dark_roomy_en',
            locale: const Locale('en'),
            brightness: Brightness.dark,
            density: UiDensity.spacious,
          ),
        ];

    for (final evidence in cases) {
      final tokens = evidence.brightness == Brightness.dark
          ? spec.dark
          : spec.light;
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            attentionInboxProvider.overrideWith(
              (_) async => AttentionInboxSections.fromEntries(const []),
            ),
            attentionBadgeSeenStoreProvider.overrideWithValue(
              _MemoryBadgeSeenStore(),
            ),
          ],
          child: MaterialApp(
            locale: evidence.locale,
            localizationsDelegates: AppLocalizations.localizationsDelegates,
            supportedLocales: AppLocalizations.supportedLocales,
            theme: buildAppTheme(
              tokens,
              evidence.brightness,
              density: evidence.density.visualDensity,
            ),
            home: const AttentionPage(),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await expectLater(
        find.byType(AttentionPage),
        matchesGoldenFile('goldens/${evidence.name}.png'),
      );
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pumpAndSettle();
    }
  });

  testWidgets('renders reviewed priority sections and unknown kinds', (
    tester,
  ) async {
    final sections = AttentionInboxSections.fromEntries([
      _entry('question', 'question-required', title: 'Permission needed'),
      _entry('runtime', 'runtime-update-ready', title: 'Codex update ready'),
      _entry('future', 'future-kind', title: 'Future broker notice'),
      _entry(
        'done',
        'run-finished',
        title: 'Long run finished',
        state: 'resolved',
      ),
    ]);

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          attentionInboxProvider.overrideWith((_) async => sections),
          attentionBadgeSeenStoreProvider.overrideWithValue(
            _MemoryBadgeSeenStore(),
          ),
        ],
        child: _localizedApp(const AttentionPage()),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('Waiting for you'), findsOneWidget);
    expect(find.text('Unread completions'), findsOneWidget);
    expect(find.text('Permission needed'), findsOneWidget);
    await tester.scrollUntilVisible(
      find.text('Recent activity · 2 unread'),
      300,
      scrollable: find.byType(Scrollable).last,
    );
    await tester.pumpAndSettle();
    expect(find.text('Recent activity · 2 unread'), findsOneWidget);
    // Rows are built as they scroll into view.
    await tester.scrollUntilVisible(
      find.text('Future broker notice'),
      300,
      scrollable: find.byType(Scrollable).last,
    );
    expect(find.text('Future broker notice'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'the pending heading names the filter, and failures are Problems',
    (
      tester,
    ) async {
      final sections = AttentionInboxSections.fromEntries([
        _entry('request', 'question-required', title: 'Respond to a question'),
        _entry('finished', 'run-finished', title: 'Inspect the result'),
        _entry('failed', 'run-failed', title: 'The run failed'),
      ]);
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            attentionInboxProvider.overrideWith((_) async => sections),
            attentionBadgeSeenStoreProvider.overrideWithValue(
              _MemoryBadgeSeenStore(),
            ),
          ],
          child: _localizedApp(const AttentionPage()),
        ),
      );
      await tester.pumpAndSettle();

      // No union name: the heading is the selected filter and its count.
      expect(find.text('All · 3'), findsOneWidget);
      expect(find.textContaining('Needs attention'), findsNothing);
      expect(find.text('Action required'), findsNothing);
      // A failed run is a problem, not a request waiting for input.
      expect(find.text('Problems'), findsOneWidget);
      expect(find.text('Waiting for you'), findsOneWidget);

      await tester.tap(find.byKey(const Key('attention-pending-filter')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Problems · 1').last);
      await tester.pumpAndSettle();
      expect(find.text('Problems · 1'), findsOneWidget);
      expect(find.byKey(const Key('attention-event-failed')), findsOneWidget);
      expect(find.byKey(const Key('attention-event-request')), findsNothing);
    },
  );

  testWidgets('pending and activity filters stay independent at 320px', (
    tester,
  ) async {
    tester.view
      ..physicalSize = const Size(320, 568)
      ..devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final sections = AttentionInboxSections.fromEntries([
      _entry('request', 'question-required', title: 'Respond to a question'),
      _entry('finished', 'run-finished', title: 'Inspect the result'),
      _entry('other', 'future-kind', title: 'Another update'),
    ]);
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          attentionInboxProvider.overrideWith((_) async => sections),
          attentionBadgeSeenStoreProvider.overrideWithValue(
            _MemoryBadgeSeenStore(),
          ),
        ],
        child: _localizedApp(const AttentionPage()),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('attention-pending-filter')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Unread completions · 1').last);
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('attention-event-request')), findsNothing);
    expect(find.byKey(const Key('attention-event-finished')), findsOneWidget);
    await tester.tap(find.byKey(const Key('attention-jump-activity')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('attention-event-other')), findsOneWidget);
    await tester.tap(find.byKey(const Key('attention-unread-filter')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('attention-event-request')), findsNothing);
    expect(find.byKey(const Key('attention-event-finished')), findsOneWidget);
    expect(find.byKey(const Key('attention-event-other')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'populated inbox visual evidence at phone tablet and desktop widths',
    (tester) async {
      final font = FontLoader('Lato')
        ..addFont(rootBundle.load('assets/fonts/Lato-Regular.ttf'))
        ..addFont(rootBundle.load('assets/fonts/Lato-Semibold.ttf'))
        ..addFont(rootBundle.load('assets/fonts/Lato-Bold.ttf'));
      await font.load();
      await (FontLoader(
        'MaterialIcons',
      )..addFont(rootBundle.load('fonts/MaterialIcons-Regular.otf'))).load();
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      for (final width in [320, 390, 820, 1440]) {
        for (final brightness in Brightness.values) {
          tester.view
            ..physicalSize = Size(width.toDouble(), 844)
            ..devicePixelRatio = 1;
          const spec = kAppPalette;
          // The page lists the newest first. Separate clock reads can fall in
          // different milliseconds and swap rows, so space the times apart.
          final at = DateTime.now().millisecondsSinceEpoch;
          final sections = AttentionInboxSections.fromEntries([
            _entry(
              'question',
              'question-required',
              title: 'Choose how session details open',
              sessionId: 's1',
              updatedAt: at,
            ),
            _entry(
              'completion',
              'run-finished',
              title:
                  'Review the reconnect tests and tidy the notification '
                  'inbox, then check that every row still opens its session',
              sessionId: 's2',
              updatedAt: at - 1,
            ),
            _entry(
              'second',
              'run-finished',
              title: 'Release notes',
              sessionId: 's3',
              updatedAt: at - 2,
            ),
            _entry(
              'quota',
              'usage-threshold',
              title: 'Claude weekly limit: 18% left',
              summary: 'Resets Sat, 26 Dec, 14:00 GMT.',
              agent: 'claude',
              actionKind: 'open-quota-settings',
              updatedAt: at - 3,
            ),
            _entry(
              'update',
              'runtime-update-ready',
              title: 'Agent runtime update available',
              actionKind: 'open-runtime-settings',
              readAt: 1,
              updatedAt: at - 4,
            ),
          ]);
          await tester.pumpWidget(
            ProviderScope(
              overrides: [
                attentionInboxProvider.overrideWith((_) async => sections),
                attentionBadgeSeenStoreProvider.overrideWithValue(
                  _MemoryBadgeSeenStore(),
                ),
              ],
              child: MaterialApp(
                localizationsDelegates: AppLocalizations.localizationsDelegates,
                supportedLocales: AppLocalizations.supportedLocales,
                theme: buildAppTheme(
                  brightness == Brightness.dark ? spec.dark : spec.light,
                  brightness,
                ),
                home: const AttentionPage(),
              ),
            ),
          );
          await tester.pumpAndSettle();
          expect(tester.takeException(), isNull);
          await expectLater(
            find.byType(AttentionPage),
            matchesGoldenFile(
              'goldens/inbox_populated_${width}_${brightness.name}.png',
            ),
          );
          await tester.pumpWidget(const SizedBox.shrink());
          await tester.pumpAndSettle();
        }
      }
    },
  );

  testWidgets('renders compact empty state without overflow', (tester) async {
    tester.view.physicalSize = const Size(360, 640);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          attentionInboxProvider.overrideWith(
            (_) async => AttentionInboxSections.fromEntries(const []),
          ),
          attentionBadgeSeenStoreProvider.overrideWithValue(
            _MemoryBadgeSeenStore(),
          ),
        ],
        child: _localizedApp(const AttentionPage()),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('Nothing needs your attention'), findsOneWidget);
    expect(find.byKey(const Key('attention-clear-all')), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('a pending request can be dismissed from its row', (
    tester,
  ) async {
    final database = AppDatabase(NativeDatabase.memory());
    addTearDown(database.close);
    final repository = DriftAttentionRepository(database);
    final request = _entry(
      'request',
      'permission-required',
      title: 'Permission needed',
    );
    final keep = _entry('keep', 'run-failed', title: 'The run failed');
    await repository.persistAttentionEventsPage(
      brokerProfileId: _scope(request.profile),
      page: AttentionEventsPage(
        events: [request.event, keep.event],
        cursor: 1,
        reset: false,
        hasMore: false,
      ),
    );
    final client = _PageBrokerClient();

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          attentionInboxProvider.overrideWith(
            (ref) => _repositoryInbox(ref, repository, request.profile),
          ),
          attentionBadgeSeenStoreProvider.overrideWithValue(
            _MemoryBadgeSeenStore(),
          ),
          attentionRepositoryProvider.overrideWithValue(repository),
          attentionProfileClientProvider.overrideWith((_, _) async => client),
          attentionClientIdProvider.overrideWith((_) async => 'page-client'),
          sessionLocalNotificationSinkProvider.overrideWithValue(
            _PageNotificationSink(),
          ),
        ],
        child: _localizedApp(const AttentionPage()),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('attention-dismiss-request')));
    await tester.pumpAndSettle();

    expect(client.dismissed, ['request']);
    expect(find.byKey(const Key('attention-event-request')), findsNothing);
    expect(find.byKey(const Key('attention-event-keep')), findsOneWidget);
  });

  testWidgets('a long history builds only the rows on screen', (tester) async {
    tester.view
      ..physicalSize = const Size(390, 844)
      ..devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final sections = AttentionInboxSections.fromEntries([
      for (var i = 0; i < 1000; i += 1)
        _entry(
          'history-$i',
          i.isEven ? 'permission-required' : 'runtime-update-ready',
          title: 'Event $i',
          state: i.isEven ? 'active' : 'resolved',
        ),
    ]);
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          attentionInboxProvider.overrideWith((_) async => sections),
          attentionBadgeSeenStoreProvider.overrideWithValue(
            _MemoryBadgeSeenStore(),
          ),
        ],
        child: _localizedApp(const AttentionPage()),
      ),
    );
    await tester.pumpAndSettle();

    final built = find
        .byWidgetPredicate(
          (widget) =>
              widget.key is ValueKey<String> &&
              (widget.key! as ValueKey<String>).value.startsWith(
                'attention-event-',
              ),
          skipOffstage: false,
        )
        .evaluate()
        .length;
    expect(built, inInclusiveRange(1, 40));
    expect(tester.takeException(), isNull);
  });

  testWidgets('classifies inbox failures without showing exception text', (
    tester,
  ) async {
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          attentionInboxProvider.overrideWith(
            (_) => Future<AttentionInboxSections>.error(
              StateError('private inbox diagnostic'),
            ),
          ),
          attentionBadgeSeenStoreProvider.overrideWithValue(
            _MemoryBadgeSeenStore(),
          ),
        ],
        child: _localizedApp(const AttentionPage()),
      ),
    );
    await tester.pumpAndSettle();

    expect(
      find.text(
        "Couldn't load your inbox. Try again. If it keeps happening, the "
        'technical details can help support.',
      ),
      findsOneWidget,
    );
    expect(find.textContaining('private inbox diagnostic'), findsNothing);
    expect(find.textContaining('Bad state'), findsNothing);
  });

  testWidgets('an arrival while the inbox is open becomes seen after load', (
    tester,
  ) async {
    final database = AppDatabase(NativeDatabase.memory());
    addTearDown(database.close);
    final badgeStore = DriftAttentionBadgeSeenStore(database);
    var cursor = 1;

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          attentionInboxProvider.overrideWith((ref) async {
            ref.watch(attentionInboxRevisionProvider);
            return AttentionInboxSections.fromEntries([
              _entry(
                'arrival-$cursor',
                'runtime-update-ready',
                title: 'Update ready',
                cursor: cursor,
              ),
            ]);
          }),
          attentionBadgeSeenStoreProvider.overrideWithValue(badgeStore),
        ],
        child: _localizedApp(const AttentionPage()),
      ),
    );
    await tester.pumpAndSettle();
    final profile = _entry(
      'scope',
      'runtime-update-ready',
      title: 'Scope',
    ).profile;
    expect(await badgeStore.loadSeenThroughCursor(_scope(profile)), 1);

    cursor = 2;
    final container = ProviderScope.containerOf(
      tester.element(find.byType(AttentionPage)),
    );
    container.read(attentionInboxRevisionProvider.notifier).state += 1;
    await tester.pumpAndSettle();

    expect(await badgeStore.loadSeenThroughCursor(_scope(profile)), 2);
  });
}

String _scope(BrokerProfile profile) =>
    RosterSource.ofProfile(profile).storageKey;

/// The inbox as the app loads it: from the store, again after each mutation.
Future<AttentionInboxSections> _repositoryInbox(
  Ref ref,
  AttentionRepository repository,
  BrokerProfile profile,
) async {
  ref.watch(attentionInboxRevisionProvider);
  final events = await repository.loadEvents(_scope(profile));
  return AttentionInboxSections.fromEntries(
    events.map((event) => AttentionInboxEntry(profile: profile, event: event)),
  );
}

Widget _localizedApp(Widget home, {Locale? locale}) {
  return MaterialApp(
    locale: locale,
    localizationsDelegates: AppLocalizations.localizationsDelegates,
    supportedLocales: AppLocalizations.supportedLocales,
    theme: ThemeData(
      extensions: [kAppPalette.light],
    ),
    home: home,
  );
}

final class _MemoryBadgeSeenStore implements AttentionBadgeSeenStore {
  final cursors = <String, int>{};

  @override
  Future<int> loadSeenThroughCursor(String brokerProfileId) async =>
      cursors[brokerProfileId] ?? 0;

  @override
  Future<int> loadUnseenCount(String brokerProfileId) async => 0;

  @override
  Future<bool> markSeenThroughCursor(String brokerProfileId, int cursor) async {
    final prior = cursors[brokerProfileId] ?? 0;
    if (prior >= cursor) return false;
    cursors[brokerProfileId] = cursor;
    return true;
  }
}

AttentionInboxEntry _entry(
  String id,
  String kind, {
  required String title,
  String state = 'active',
  String profileId = 'profile',
  int cursor = 1,
  String? sessionId,
  int? createdAt,
  int? updatedAt,
  int? readAt,
  String? summary,
  String? agent,
  String actionKind = 'open-attention-inbox',
}) {
  final now = DateTime.now().millisecondsSinceEpoch;
  return AttentionInboxEntry(
    profile: BrokerProfile(
      id: profileId,
      displayName: 'Test workstation',
      baseUri: Uri.parse('http://127.0.0.1:7734'),
      createdAt: DateTime(2026),
    ),
    event: AttentionEventView(
      id: id,
      cursor: cursor,
      revision: 1,
      presentationRevision: 1,
      kind: kind,
      state: state,
      severity: 'informational',
      dedupeKey: id,
      createdAt: createdAt ?? now,
      updatedAt: updatedAt ?? now,
      resolvedAt: state == 'resolved' ? now : null,
      readAt: readAt,
      title: title,
      summary: summary,
      agent: agent ?? (sessionId == null ? null : 'claude'),
      sessionId: sessionId,
      sessionTitle: sessionId == null ? null : title,
      action: sessionId == null
          ? AttentionEventAction(kind: actionKind)
          : AttentionEventAction(
              kind: 'open-session',
              tool: 'claude',
              sessionId: sessionId,
            ),
    ),
  );
}

final class _PageBrokerClient extends BrokerClient {
  _PageBrokerClient() : super(baseUrl: 'http://127.0.0.1:7734');

  final bulkRequests = <List<(String, int)>>[];
  final dismissed = <String>[];

  @override
  Future<Map<String, dynamic>> dismissAttentionEvent(
    String eventId, {
    required String clientId,
  }) async {
    dismissed.add(eventId);
    return const {};
  }

  @override
  Future<AttentionBulkDismissResponse> dismissAttentionEvents(
    List<AttentionBulkDismissItem> events, {
    required String clientId,
  }) async {
    bulkRequests.add([
      for (final event in events) (event.eventId, event.revision),
    ]);
    return AttentionBulkDismissResponse(
      accepted: [
        for (final event in events)
          AttentionBulkDismissAccepted(
            eventId: event.eventId,
            revision: event.revision,
            dismissedAt: DateTime(2026, 7, 26).millisecondsSinceEpoch,
          ),
      ],
      stale: const [],
      notFound: const [],
    );
  }
}

final class _PageNotificationSink implements BrokerNotificationSink {
  int clearManyCallCount = 0;

  @override
  Future<void> clear(String id) async {}

  @override
  Future<void> clearMany(Iterable<String> ids) async {
    clearManyCallCount += 1;
  }

  @override
  Future<void> clearAll() async {}

  @override
  Future<BrokerNotificationDeliveryResult> show(
    BrokerNotificationRequest request,
  ) async => BrokerNotificationDeliveryResult.shown;
}
