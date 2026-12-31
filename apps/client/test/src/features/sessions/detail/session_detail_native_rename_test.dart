// Behavior files retain a common import set to keep split diffs mechanical.
// ignore_for_file: unused_import, unnecessary_import

import 'dart:async';
import 'package:broker_client/broker_client.dart';
import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/design/app_palette.dart';
import 'package:cosyncing_client/src/design/app_theme.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/session_artifact_preview_result.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_page.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_store.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_ref.dart';
import 'package:cosyncing_client/src/features/sessions/requests/session_command_args_codec.dart';
import 'package:cosyncing_client/src/features/sessions/sessions.dart';
import 'package:cosyncing_client/src/features/settings/data/session_display_preferences_store.dart';
import 'package:cosyncing_client/src/features/settings/data/session_notification_settings_store.dart';
import 'package:cosyncing_client/src/features/transfers/data/local_transfer_file_opener.dart';
import 'package:cosyncing_client/src/features/voice/controller/voice_input_controller.dart';
import 'package:cosyncing_client/src/platform/speech/speech_capabilities.dart';
import 'package:cosyncing_client/src/platform/speech/speech_input.dart';
import 'package:cosyncing_client/src/platform/speech/speech_input_state.dart';
import 'package:cosyncing_client/src/platform/speech/speech_recognition_policy.dart';
import 'package:flutter/gestures.dart'
    show PointerDeviceKind, kSecondaryMouseButton;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import '../../../../support/in_memory_session_display_preferences_store.dart';
import '../../../../support/in_memory_session_live_state_view_store.dart';
import '../../../../support/session_detail_page_test_harness.dart';

void main() {
  group('SessionDetailPage native rename', () {
    SessionWireEvent sessionEvent(String title) => SessionWireEvent(
      info: SessionInfo.fromJson({
        'id': 'session-1',
        'tool': 'claude',
        'title': title,
        'status': 'idle',
        'attachMode': 'observe',
      }),
    );

    for (final gesture in ['long press', 'long click', 'right click']) {
      testWidgets(
        '$gesture opens the rename dialog directly and renames a session tab',
        (tester) async {
          final client = FakeBrokerClient();
          final tabs = InMemoryOpenSessionsStore(
            snapshot: const OpenSessionsSnapshot(
              refs: [
                SessionRef(
                  tool: 'claude',
                  id: 'session-1',
                  title: 'Before',
                  status: SessionStatus.idle,
                ),
              ],
              activeKey: 'claude/session-1',
            ),
          );
          await tester.binding.setSurfaceSize(const Size(600, 800));
          addTearDown(() => tester.binding.setSurfaceSize(null));
          await tester.pumpWidget(
            buildSessionDetailTestPage(
              events: [sessionEvent('Before')],
              brokerClient: client,
              openSessionsStore: tabs,
            ),
          );
          await tester.pumpAndSettle();
          final tab = find.byKey(
            const Key('open-session-tab-claude/session-1'),
          );
          if (gesture == 'right click') {
            await tester.tap(
              tab,
              buttons: kSecondaryMouseButton,
              kind: PointerDeviceKind.mouse,
            );
          } else if (gesture == 'long click') {
            await tester.longPress(tab, kind: PointerDeviceKind.mouse);
          } else {
            // A shorter hold lifts the tab to move it.
            final finger = await tester.startGesture(tester.getCenter(tab));
            await tester.pump(const Duration(milliseconds: 500));
            await tester.pump(const Duration(milliseconds: 500));
            await finger.up();
          }
          await tester.pumpAndSettle();
          expect(find.byType(AlertDialog), findsOneWidget);
          await tester.enterText(
            find.byKey(const Key('session-rename-dialog-input')),
            'From tab',
          );
          await tester.pumpAndSettle();
          await tester.tap(find.text('Save'));
          await tester.pumpAndSettle();
          expect(client.renameSessionCount, 1);
          expect(client.lastRenameTitle, 'From tab');
          expect(
            find.descendant(of: tab, matching: find.text('From tab')),
            findsOneWidget,
          );
        },
      );
    }

    testWidgets('hides rename when the broker capability is unavailable', (
      tester,
    ) async {
      final brokerClient = FakeBrokerClient(
        agents: [fakeAgentInfo(canRenameNative: false)],
      );
      await tester.pumpWidget(
        buildSessionDetailTestPage(
          events: [sessionEvent('Read only title')],
          brokerClient: brokerClient,
        ),
      );
      await tester.pumpAndSettle();

      expect(
        find.byKey(const Key('session-detail-rename-button')),
        findsNothing,
      );
    });
  });
}
