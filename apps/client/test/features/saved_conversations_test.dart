// Conversations saved whole on the device: when they are fetched, and what
// the reader has of them once the server is out of reach.
import 'dart:async';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/features/sessions/archive/conversation_archive.dart';
import 'package:cosyncing_client/src/features/sessions/archive/conversation_saving_settings.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/platform/connection/unmetered_power.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import '../support/feature/cosyncing_app.dart';
import '../support/feature/paging_broker.dart';
import '../support/feature/roster_driver.dart';
import '../support/feature/transcript_reader.dart';

final AppLocalizations en = lookupAppLocalizations(const Locale('en'));

void main() {
  featureTest(
    'a phone saves recent conversations on Wi-Fi while it charges, and shows '
    'them to the beginning without a connection',
    (f) async {
      final power = StreamController<UnmeteredPower>.broadcast();
      addTearDown(power.close);
      final studio = f.network.add('http://studio.test:7734')
        ..addSession('s1', 'Fix login', cwd: '/work/studio')
        ..addSession('s2', 'Look around', origin: 'subagent')
        ..addSession(
          's3',
          'Last month',
          updatedAt: DateTime.now().subtract(const Duration(days: 30)),
        );
      final paging = FixturePagingBroker(
        studio,
        total: 260,
        row: shortPagingRow,
        now: () => f.tester.binding.clock.now(),
      );
      await f.storage.seedServer(studio);
      final app = await f.launch(
        viewport: FeatureViewport.phone,
        overrides: [
          unmeteredPowerProvider.overrideWith((ref) => power.stream),
          initialConversationSavingProvider.overrideWith(
            (_) => const ConversationSavingSettings(),
          ),
        ],
      );

      power.add((wifi: true, charging: false));
      await app.elapse(const Duration(seconds: 10));
      power.add((wifi: false, charging: true));
      await app.elapse(const Duration(seconds: 10));
      expect(paging.attaches, isEmpty);

      power.add((wifi: true, charging: true));
      await app.elapse(const Duration(seconds: 10));
      expect(paging.attaches.single['readOnly'], '1');
      expect(
        [for (final request in paging.requests) request.cursor],
        ['b260', 'b160', 'b60'],
      );
      expect(f.network.sockets.single.closedByApp, isTrue);

      // The conversation was never opened here. Now the server is gone.
      studio.reachable = false;
      await app.go('/sessions/codex/s1');
      await app.elapse(const Duration(seconds: 2));
      expect(find.textContaining('Short row 259.'), findsOneWidget);
      for (
        var i = 0;
        i < 60 && find.textContaining('Short row 0.').evaluate().isEmpty;
        i++
      ) {
        await app.drag(1200);
        await app.elapse(const Duration(milliseconds: 200));
      }
      expect(find.textContaining('Short row 0.'), findsOneWidget);
      expect(
        find.byKey(const Key('session-history-start-marker')),
        findsOneWidget,
      );
    },
  );

  featureTest(
    'the search of the list looks into saved conversations and opens one at '
    'the message',
    (f) async {
      final studio = f.network.add('http://studio.test:7734')
        ..addSession('s1', 'Fix login', cwd: '/work/studio');
      final paging = FixturePagingBroker(
        studio,
        total: 460,
        row: shortPagingRow,
        now: () => f.tester.binding.clock.now(),
      );
      await f.storage.seedServer(studio);
      final app = await f.launch(
        viewport: FeatureViewport.phone,
        overrides: [
          unmeteredPowerProvider.overrideWith(
            (ref) => Stream.value((wifi: true, charging: true)),
          ),
          initialConversationSavingProvider.overrideWith(
            (_) => const ConversationSavingSettings(),
          ),
        ],
      );
      await app.elapse(const Duration(seconds: 20));
      expect(paging.requests.last.cursor, 'b60');

      Future<void> open(int row) async {
        await app.tapKey('workspace-open-drawer');
        await app.search('row $row.');
        await app.elapse(const Duration(seconds: 1));
        expect(find.byKey(const Key('saved-search-title')), findsOneWidget);
        expect(
          find.text(en.savedSearchSearched(1)),
          findsOneWidget,
        );
        await app.tapKey('saved-match-user-message:key:short-$row');
        await app.elapse(const Duration(seconds: 2));
      }

      // At the top of the chat, with what followed it below.
      Future<void> shows(int row) async {
        final message = find.textContaining('Short row $row.').hitTestable();
        expect(message, findsOneWidget);
        expect(app.tester.getTopLeft(message).dy, lessThan(200));
        expect(find.textContaining('Short row ${row + 1}.'), findsOneWidget);
      }

      // Connected, the server is asked for the message's page only.
      paging.requests.clear();
      await open(37);
      await shows(37);
      expect(paging.requests.map((request) => request.cursor), ['b60']);

      // Rewritten since: its saved position is refused, the message is there.
      paging
        ..pageRows = 90
        ..failNext = 1
        ..failureCode = 'HISTORY_CURSOR_DIVERGED'
        ..requests.clear();
      await open(215);
      await shows(215);
      expect(
        paging.requests.map((request) => request.cursor),
        ['b260', 'b360', 'b270'],
      );

      // Without a connection the saved page is shown, in its place.
      studio.reachable = false;
      paging.socket.drop();
      await app.elapse(const Duration(seconds: 1));
      await open(215);
      await shows(215);
      await open(37);
      await shows(37);
    },
  );

  featureTest(
    'a match on another server opens there, also while it does not answer',
    (f) async {
      final studio = f.network.add('http://studio.test:7734')
        ..addSession('s1', 'Fix login');
      final lab = f.network.add('http://lab.test:7734')..reachable = false;
      await f.storage.seedServer(studio);
      final profile = await f.storage.seedServer(lab, active: false);
      await f.storage.conversations.start(
        RosterSource.ofProfile(profile).storageKey,
        const SessionDetailKey(tool: 'codex', sessionId: 'l1'),
        SavedPart(
          end: 'b2',
          rows: [
            for (final row in [0, 1])
              AgentMessage.fromJson(shortPagingRow(row)),
          ],
        ),
        title: 'Lab notes',
        usedAt: 1,
      );
      final app = await f.launch(viewport: FeatureViewport.phone);
      await app.tapKey('workspace-open-drawer');
      await app.tap(find.text(en.serverScopeAll).last);
      await app.tester.enterText(
        find.byKey(const Key('server-roster-search')),
        'short row 1',
      );
      await app.waitFor(find.text('Lab notes'));
      await app.tapKey('saved-match-user-message:key:short-1');
      await app.elapse(const Duration(seconds: 5));
      expect(find.text('Lab notes'), findsOneWidget);
      expect(find.textContaining('Short row 1.').hitTestable(), findsOneWidget);
    },
  );
}
