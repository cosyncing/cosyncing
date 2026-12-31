// Conversations saved whole on the device: when they are fetched, and what
// the reader has of them once the server is out of reach.
import 'dart:async';

import 'package:cosyncing_client/src/features/sessions/archive/conversation_saving_settings.dart';
import 'package:cosyncing_client/src/platform/connection/unmetered_power.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import '../support/feature/cosyncing_app.dart';
import '../support/feature/paging_broker.dart';
import '../support/feature/transcript_reader.dart';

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
}
