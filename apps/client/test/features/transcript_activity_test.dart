// F03a — The activity band above the composer (background agents, commands,
// goal and task panels), durations, goal actions, and the context meter and
// Status telemetry. Rows arrive as history or live frames over the fake
// session socket; every assertion is on what the user sees.
//
// Start times are stamped relative to the host clock (the app measures
// running work against it); nothing here asserts an elapsed wall time.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import '../support/feature/app_driver.dart';
import '../support/feature/cosyncing_app.dart';
import '../support/feature/roster_driver.dart';
import '../support/feature/session_driver.dart';
import '../support/feature/transcript_wire.dart';

Map<String, Object?> activity(
  String key,
  String title,
  String status, {
  String kind = 'subagent',
  int? startedAtMs,
  int? elapsedMs,
  Map<String, Object?> extra = const {},
}) => {
  'type': 'agent-activity',
  'key': key,
  'kind': kind,
  'title': title,
  'status': status,
  'startedAtMs': ?startedAtMs,
  'elapsedMs': ?elapsedMs,
  'agentsDone': status == 'running' ? 0 : 1,
  'agentsTotal': 1,
  ...extra,
};

const idleStatus = {'type': 'status', 'status': 'idle'};

/// Two finished agents ahead of two running ones in arrival order, with an
/// idle sweep in between: the shape of the reported screenshot.
List<Map<String, Object?>> reportedBand(int now) => [
  activity(
    'agent:map',
    'Map speed reader time anchors',
    'running',
    startedAtMs: now - 523000,
  ),
  activity(
    'agent:speed',
    'Claude Code output speed reader',
    'running',
    startedAtMs: now - 6300000,
  ),
  // Review reaches the client first although Benchmark started earlier, as
  // after a reconnect's history window opens past Benchmark's launch frame.
  activity(
    'agent:review',
    'Review PRs 229 and 230',
    'running',
    startedAtMs: now - 318000,
  ),
  activity(
    'agent:bench',
    'Benchmark PRs 229 and 230',
    'running',
    startedAtMs: now - 397000,
  ),
  activity(
    'agent:speed',
    'Claude Code output speed reader',
    'done',
    startedAtMs: now - 6300000,
    elapsedMs: 6300000,
  ),
  activity(
    'agent:map',
    'Map speed reader time anchors',
    'done',
    startedAtMs: now - 523000,
    elapsedMs: 523000,
  ),
  // The parent's turn ends with both background agents still out; the sweep
  // drops them and their next frames bring them back, review first.
  idleStatus,
  activity(
    'agent:review',
    'Review PRs 229 and 230',
    'running',
    startedAtMs: now - 318000,
  ),
  activity(
    'agent:bench',
    'Benchmark PRs 229 and 230',
    'running',
    startedAtMs: now - 397000,
  ),
];

Finder row(String key) =>
    find.byKey(ValueKey('session-live-state-row-activity:$key'));

/// The button of one kind above the message box.
Finder kind(String id) => find.byKey(ValueKey('session-background-$id'));
Finder says(String id, String text) =>
    find.descendant(of: kind(id), matching: find.text(text));
Finder card(String key) =>
    find.byKey(ValueKey('session-agent-activity-activity:$key'));

const toggle = Key('session-agent-activity-toggle');

extension on AppDriver {
  double top(Finder finder) => tester.getTopLeft(finder).dy;

  Future<void> openKind(String id) => tap(kind(id));

  String textIn(String key, String id) => tester
      .widget<Text>(
        find.descendant(of: card(id), matching: find.byKey(Key(key))),
      )
      .data!;

  void expectAbove(Finder upper, Finder lower, {String? reason}) =>
      expect(top(upper), lessThan(top(lower)), reason: reason);
}

void main() {
  featureTest('Status and chat share compact activity dismissals', (f) async {
    final app = await openTranscript(f, [
      activity(
        'cmd:done',
        'Run focused checks',
        'done',
        kind: 'command',
        elapsedMs: 14000,
        extra: {
          'subtitle':
              r'PATH=/snap/bin:$PATH bun run check web --only web-composer',
        },
      ),
      activity('agent:live', 'Review layout', 'running'),
      activity(
        'cmd:live',
        'Keep the diagnostics open',
        'running',
        kind: 'command',
        extra: {'subtitle': 'bun run check client'},
      ),
    ], viewport: FeatureViewport.phoneTall);
    await app.tapKey('session-detail-view-menu');
    expect(
      find.byKey(const Key('session-detail-view-item-expand')),
      findsNothing,
    );
    await app.tapKey('session-detail-view-item-status');
    expect(app.textIn('session-agent-activity-elapsed', 'cmd:done'), '14s');
    await app.tap(
      find.descendant(of: card('cmd:done'), matching: find.byKey(toggle)),
    );
    expect(find.textContaining('PATH=/snap/bin:'), findsWidgets);
    await app.tap(
      find.descendant(of: card('cmd:live'), matching: find.byKey(toggle)),
    );
    expect(find.textContaining('bun run check client'), findsOneWidget);
    await app.tapKey('session-status-clear-finished');
    expect(find.textContaining('bun run check client'), findsOneWidget);
    expect(card('cmd:done'), findsNothing);
    await app.tester.drag(
      find.byKey(
        const ValueKey('session-live-state-swipe-activity:agent:live'),
      ),
      const Offset(500, 0),
    );
    await app.settle();
    expect(card('agent:live'), findsNothing);
    expect(find.textContaining('bun run check client'), findsOneWidget);
    await app.tapKey('session-detail-view-menu');
    await app.tapKey('session-detail-view-item-chat');
    expect(kind('ended'), findsNothing);
    expect(kind('agents'), findsNothing);
    expect(kind('commands'), findsOneWidget);
    await app.tapKey('session-detail-information');
    // On a phone the details are a page of the session's sheet.
    expect(find.byType(BottomSheet), findsOneWidget);
    expect(find.byKey(const Key('session-sheet-back')), findsOneWidget);
    await app.dismissModal();
  });

  group('buttons above the message box', () {
    featureTest('each kind has one button; its list has live work oldest '
        'first and outcomes newest first', (f) async {
      final now = DateTime.now().millisecondsSinceEpoch;
      final app = await openTranscript(
        f,
        reportedBand(now),
        tool: 'claude',
        viewport: FeatureViewport.desktop,
      );
      expect(says('agents', '2 agents'), findsOneWidget);
      expect(says('ended', '2 done'), findsOneWidget);
      expect(kind('commands'), findsNothing);
      // They stand between the conversation and the message box.
      final box = find.byKey(const Key('session-detail-prompt-input'));
      app.expectAbove(kind('agents'), box);
      final place = app.top(kind('agents'));

      await app.openKind('agents');
      app.expectAbove(row('agent:bench'), row('agent:review'));
      expect(row('agent:map'), findsNothing);
      // A lone agent's 0/1 says nothing its own state does not.
      expect(find.textContaining('0/1'), findsNothing);
      // The list opens over the conversation and moves nothing.
      app.expectAbove(row('agent:review'), kind('agents'));
      expect(app.top(kind('agents')), place);
      await app.dismissModal();
      expect(row('agent:bench'), findsNothing);

      await app.openKind('ended');
      app.expectAbove(row('agent:map'), row('agent:speed'));
      expect(row('agent:bench'), findsNothing);
    });

    featureTest('what ends while its list is open stays there with its '
        'outcome', (f) async {
      final now = DateTime.now().millisecondsSinceEpoch;
      final studio = f.network.add('http://studio.test:7734');
      final app = await openTranscript(
        f,
        reportedBand(now),
        tool: 'claude',
        viewport: FeatureViewport.desktop,
        broker: studio,
      );
      await app.openKind('agents');
      Map<String, Object?> ended(String key, String title, int elapsed) =>
          activity(
            key,
            title,
            'done',
            startedAtMs: now - elapsed,
            elapsedMs: elapsed,
          );
      await app.live(
        studio,
        ended('agent:bench', 'Benchmark PRs 229 and 230', 397000),
      );
      expect(
        app.textIn('session-agent-activity-outcome', 'agent:bench'),
        // It ended just now.
        matches(RegExp(r'^Done · .*\d{1,2}:\d{2} [AP]M$')),
      );
      expect(
        app.textIn('session-agent-activity-elapsed', 'agent:bench'),
        '6m 37s',
      );
      expect(says('agents', 'Review PRs 229 and 230'), findsOneWidget);
      expect(says('ended', '3 done'), findsOneWidget);

      await app.live(
        studio,
        ended('agent:review', 'Review PRs 229 and 230', 318000),
      );
      expect(row('agent:review'), findsOneWidget);
      expect(kind('agents'), findsNothing);
      expect(says('ended', '4 done'), findsOneWidget);
    });

    featureTest('Clear finished dismisses every outcome and keeps live work; '
        'a row dismisses only itself', (f) async {
      final now = DateTime.now().millisecondsSinceEpoch;
      final app = await openTranscript(
        f,
        reportedBand(now),
        tool: 'claude',
        viewport: FeatureViewport.phone,
        deepLink: true,
      );
      await app.openKind('ended');
      await app.tap(
        find.byKey(
          const ValueKey('session-live-state-dismiss-activity:agent:map'),
        ),
      );
      expect(row('agent:map'), findsNothing);
      expect(row('agent:speed'), findsOneWidget);
      expect(says('ended', '1 done'), findsOneWidget);

      await app.tapKey('session-live-state-clear-finished');
      expect(row('agent:speed'), findsNothing);
      expect(find.byType(BottomSheet), findsNothing);
      expect(kind('ended'), findsNothing);
      expect(says('agents', '2 agents'), findsOneWidget);
    });

    featureTest('the arrow of an agent opens its own session', (f) async {
      final studio = f.network.add('http://studio.test:7734')
        ..addSession(
          's1',
          'Fix login',
          tool: 'claude',
          cwd: '/work/studio',
          nativeId: 's1-native',
        )
        ..addSession(
          'child',
          'Review the layout',
          tool: 'claude',
          cwd: '/work/studio',
          nativeId: 'child-native',
          parentThreadId: 's1-native',
        )
        ..transcripts['child'] = [answerRow('The layout holds.', key: 'a1')];
      final app = await openTranscript(
        f,
        [
          activity('agent:child-native', 'Look at the layout', 'running'),
          activity('agent:other', 'Nothing to open', 'running'),
        ],
        tool: 'claude',
        viewport: FeatureViewport.phone,
        broker: studio,
      );
      await app.openKind('agents');
      final arrow = find.byKey(const Key('session-agent-activity-open'));
      expect(arrow, findsOneWidget);
      await app.tap(arrow);
      expect(find.byType(BottomSheet), findsNothing);
      expect(app.openTabKeys, contains('claude/child'));
      await app.waitFor(find.text('The layout holds.'));
    });

    featureTest('a harness that stamps no start time keeps first-seen order '
        'through the idle sweep, live and replayed from history alike', (
      f,
    ) async {
      // OpenCode, Grok and Antigravity report no startedAtMs: their running
      // agents order by first sight, and a sweep must not re-file one behind
      // the other when it comes back.
      final frames = [
        activity('agent:first', 'First agent', 'running'),
        activity('agent:second', 'Second agent', 'running'),
        idleStatus,
        activity('agent:second', 'Second agent', 'running'),
        activity('agent:first', 'First agent', 'running'),
      ];
      final studio = f.network.add('http://studio.test:7734');
      final app = await openTranscript(
        f,
        const [],
        tool: 'claude',
        viewport: FeatureViewport.desktop,
        broker: studio,
      );
      await app.liveAll(studio, frames);

      await app.openKind('agents');
      app.expectAbove(row('agent:first'), row('agent:second'));
      await app.dismissModal();

      // The same frames as another session's saved history: the band the
      // reader finds after a reload is the one they watched arrive.
      studio
        ..addSession('s2', 'Replayed', tool: 'claude', cwd: '/work/studio')
        ..transcripts['s2'] = frames;
      await app.go('/sessions/claude/s2');
      await app.waitFor(kind('agents'));
      await app.openKind('agents');
      app.expectAbove(row('agent:first'), row('agent:second'));
    });

    featureTest('on a phone five kinds at once still fit, and a question is '
        'shown in full', (f) async {
      final now = DateTime.now().millisecondsSinceEpoch;
      final studio = f.network.add('http://studio.test:7734');
      Map<String, Object?> goal(String status) => {
        'type': 'goal-state',
        'key': 'current',
        'status': status,
        'title': 'Ship the notes',
        'detail': 'Which version number?',
        'startedAt': now - 300000,
      };
      final app = await openTranscript(
        f,
        [
          ...reportedBand(now),
          activity('cmd:watch', 'bun run watch', 'running', kind: 'command'),
          activity('cmd:lint', 'bun run lint', 'error', kind: 'command'),
          goal('active'),
          {
            'type': 'task-list-state',
            'key': 'plan',
            'status': 'running',
            'items': [
              {'title': 'Read', 'status': 'done'},
              {'title': 'Write', 'status': 'in-progress'},
            ],
          },
        ],
        tool: 'claude',
        viewport: FeatureViewport.phone,
        broker: studio,
        deepLink: true,
      );
      // Symbols and figures only, where names have no room.
      expect(says('goal:current', '5m'), findsOneWidget);
      expect(says('task-list:plan', '1/2'), findsOneWidget);
      expect(says('agents', '2'), findsOneWidget);
      expect(says('commands', 'bun run watch'), findsNothing);
      final semantics = app.tester.ensureSemantics();
      await app.settle();
      expect(find.bySemanticsLabel('2 agents'), findsOneWidget);
      semantics.dispose();
      expect(app.tester.takeException(), isNull);
      expect(find.text('Which version number?'), findsNothing);

      await app.live(studio, goal('blocked'));
      expect(kind('goal:current'), findsNothing);
      expect(find.text('Which version number?'), findsOneWidget);
      expect(app.tester.takeException(), isNull);
    });

    featureTest('an agent with nothing to reveal is a plain row on every '
        'status; a workflow with children expands onto them', (f) async {
      final now = DateTime.now().millisecondsSinceEpoch;
      final app = await openTranscript(
        f,
        [
          activity(
            'agent:live',
            'Review PRs 229 and 230',
            'running',
            startedAtMs: now - 318000,
          ),
          activity(
            'agent:over',
            'Map speed reader time anchors',
            'done',
            startedAtMs: now - 523000,
            elapsedMs: 523000,
          ),
        ],
        tool: 'claude',
        viewport: FeatureViewport.desktop,
      );
      for (final (id, key) in [
        ('agents', 'agent:live'),
        ('ended', 'agent:over'),
      ]) {
        await app.openKind(id);
        expect(card(key), findsOneWidget, reason: key);
        expect(
          find.descendant(of: card(key), matching: find.byKey(toggle)),
          findsNothing,
          reason: key,
        );
        await app.dismissModal();
      }
    });

    featureTest('a workflow with children still expands onto them', (f) async {
      final app = await openTranscript(
        f,
        [
          {
            'type': 'agent-activity',
            'key': 'wf:review',
            'kind': 'workflow',
            'title': 'Review fan-out',
            'status': 'running',
            'agentsDone': 1,
            'agentsTotal': 2,
            'children': [
              {'key': 'diff', 'title': 'Read the diff', 'status': 'done'},
              {
                'key': 'tests',
                'title': 'Check the tests',
                'status': 'running',
              },
            ],
          },
        ],
        tool: 'claude',
        viewport: FeatureViewport.desktop,
      );
      // A fan-out of two is news, so the button carries its progress.
      expect(says('agents', '1/2'), findsOneWidget);
      await app.openKind('agents');
      // The only one of its kind shows its steps at once.
      expect(find.text('Read the diff'), findsOneWidget);
      expect(find.text('Check the tests'), findsOneWidget);
      await app.tap(
        find.descendant(of: card('wf:review'), matching: find.byKey(toggle)),
      );
      expect(find.text('Check the tests'), findsNothing);
    });
  });

  group('durations', () {
    Future<AppDriver> openCard(
      FeatureContext f,
      Map<String, Object?> frame,
    ) async {
      final app = await openTranscript(
        f,
        [frame],
        tool: 'claude',
        viewport: FeatureViewport.desktop,
      );
      await app.openKind(frame['status'] == 'running' ? 'agents' : 'ended');
      return app;
    }

    final elapsed = find.byKey(const Key('session-agent-activity-elapsed'));
    String summary(AppDriver app) => app.tester.widget<Text>(elapsed).data!;

    Map<String, Object?> agent(String status, {int? elapsedMs}) => activity(
      'subagent-1',
      'Review the change set',
      status,
      elapsedMs: elapsedMs,
    );

    featureTest('a finished card with no measured duration shows none, and '
        'stays showing none', (f) async {
      final app = await openCard(f, agent('done'));
      expect(card('subagent-1'), findsOneWidget);
      expect(elapsed, findsNothing);
      // A duration invented from the card's own first-render guess would
      // appear and keep climbing.
      await app.elapse(const Duration(minutes: 2));
      expect(elapsed, findsNothing);
    });

    featureTest('a finished card reports the duration it was given and stops '
        'there', (f) async {
      final app = await openCard(f, agent('done', elapsedMs: 42000));
      expect(summary(app), '42s');
      await app.elapse(const Duration(minutes: 2));
      expect(summary(app), '42s');
    });

    featureTest('a running card keeps a duration when the tool reported '
        'none, and reports the measured one once it is larger', (f) async {
      // A quiet running agent emits nothing for minutes, so the card floors
      // its elapsed at the wall clock.
      final quiet = await openCard(f, agent('running'));
      expect(summary(quiet), matches(r'^\d+s$'));
    });

    featureTest('a running card reports the measured duration', (f) async {
      // A running card floors its duration at the wall clock, and with no
      // start time in the fixture that clock is back-derived from this
      // elapsedMs against the real host clock. The figure on screen is
      // therefore the measured 5s plus whatever real time has passed since
      // the card was built, and a widget test cannot freeze DateTime.now():
      // asserting the exact second failed whenever a loaded machine spent one
      // between the first frame and this check. What has to hold is that the
      // measured figure reached the card, and that nothing inflated it beyond
      // the time this test itself has taken.
      final openedAt = DateTime.now();
      final app = await openCard(f, agent('running', elapsedMs: 5000));
      final spentMs = DateTime.now().difference(openedAt).inMilliseconds;
      final rendered = RegExp(r'^(\d+)s$').firstMatch(summary(app));
      expect(rendered, isNotNull, reason: summary(app));
      expect(
        int.parse(rendered!.group(1)!),
        inInclusiveRange(5, (5_000 + spentMs) ~/ 1_000),
      );
    });

    featureTest('a finished command that wrote nothing says so, not that '
        'progress is live; a running one keeps its own wording', (f) async {
      final done = await openTranscript(
        f,
        [
          activity(
            'cmd:quiet',
            'Build the bundle',
            'done',
            kind: 'command',
            elapsedMs: 4000,
            extra: {'exitCode': 0},
          ),
        ],
        tool: 'claude',
        viewport: FeatureViewport.desktop,
      );
      await done.openKind('ended');
      expect(find.text('No output'), findsOneWidget);
      expect(
        find.text('Progress remains live until the Server reports completion.'),
        findsNothing,
      );
    });

    featureTest('a running command with nothing on stdout yet says so', (
      f,
    ) async {
      final app = await openTranscript(
        f,
        [
          activity(
            'cmd:quiet',
            'Build the bundle',
            'running',
            kind: 'command',
            elapsedMs: 4000,
          ),
        ],
        tool: 'claude',
        viewport: FeatureViewport.desktop,
      );
      await app.openKind('commands');
      expect(find.text('No output yet'), findsOneWidget);
    });
  });

  group('goal and task panels', () {
    const goalStrip = ValueKey('session-background-goal:current');
    const taskStrip = ValueKey('session-background-task-list:plan');

    Map<String, Object?> goal(String status, String title, {int? elapsedMs}) =>
        {
          'type': 'goal-state',
          'key': 'current',
          'status': status,
          'title': title,
          'elapsedMs': ?elapsedMs,
        };

    Map<String, Object?> tasks(String status, List<Map<String, Object?>> i) => {
      'type': 'task-list-state',
      'key': 'plan',
      'status': status,
      'title': 'Launch checklist',
      'items': i,
    };

    featureTest('state panels upsert by key and stay out of the transcript', (
      f,
    ) async {
      final studio = f.network.add('http://studio.test:7734');
      final app = await openTranscript(
        f,
        const [],
        broker: studio,
        viewport: FeatureViewport.desktop,
      );
      await app.liveAll(studio, [
        goal('active', 'Obsolete objective'),
        goal('paused', 'Current objective', elapsedMs: 42000),
        tasks('running', [
          {'title': 'Old task', 'status': 'open'},
        ]),
        tasks('done', [
          {'title': 'Current task', 'status': 'done'},
        ]),
      ]);

      expect(find.byKey(const Key('session-live-state-surface')), findsOne);
      expect(find.byKey(goalStrip), findsOneWidget);
      expect(find.text('Obsolete objective'), findsNothing);
      expect(find.byKey(taskStrip), findsNothing);
      expect(says('goal:current', 'Paused'), findsOneWidget);
      expect(says('ended', '1 done'), findsOneWidget);
      expect(find.text('Goal state'), findsNothing);
      expect(find.text('Task list state'), findsNothing);

      await app.tap(find.byKey(goalStrip));
      expect(find.text('Current objective'), findsWidgets);
      // The finished checklist is an outcome.
      expect(find.text('Launch checklist'), findsNothing);
      await app.dismissModal();
      await app.openKind('ended');
      expect(find.text('Launch checklist'), findsOneWidget);
      await app.tap(find.text('Launch checklist'));
      expect(find.text('Current task'), findsOneWidget);
      expect(find.text('Old task'), findsNothing);
      // One tap toggles once; a second handler would leave it unchanged.
      await app.tap(find.text('Launch checklist'));
      expect(find.text('Current task'), findsNothing);
      await app.tap(find.text('Launch checklist'));
      expect(find.text('Current task'), findsOneWidget);
    });

    featureTest('expanded task rows render at the transcript body scale', (
      f,
    ) async {
      final app = await openTranscript(
        f,
        [
          tasks('running', [
            {
              'title': 'Current task',
              'status': 'in-progress',
              'detail': 'Halfway there',
              'priority': 'high',
            },
          ]),
        ],
        viewport: FeatureViewport.desktop,
      );
      await app.tap(find.byKey(taskStrip));

      final row = find.byKey(const Key('session-task-item-0'));
      expect(row, findsOneWidget);
      final icon = app.tester.widget<Icon>(
        find.descendant(of: row, matching: find.byIcon(Icons.pending_outlined)),
      );
      expect(icon.size, 20);
      final theme = Theme.of(app.tester.element(row)).textTheme;
      final title = app.tester.widget<Text>(
        find.descendant(of: row, matching: find.text('Current task')),
      );
      expect(title.style?.fontSize, theme.bodyLarge?.fontSize);
      final detail = app.tester.widget<Text>(
        find.descendant(of: row, matching: find.text('Halfway there')),
      );
      expect(detail.style?.fontSize, theme.bodyMedium?.fontSize);
    });

    for (final locale in const ['en', 'zh']) {
      featureTest('a finished task list stays pinned in $locale, also while '
          'it is open', (f) async {
        final app = await openTranscript(
          f,
          [
            tasks('done', [
              {'title': 'Ship it', 'status': 'done'},
            ]),
          ],
          locale: locale,
          viewport: FeatureViewport.desktop,
        );
        expect(kind('ended'), findsOneWidget);
        // A 3 second auto-archive once removed it, and keyed on the
        // localized label so it never fired in Chinese.
        await app.elapse(const Duration(seconds: 4));
        expect(kind('ended'), findsOneWidget);

        await app.tap(kind('ended'));
        await app.tap(find.byKey(const Key('session-task-list-expansion')));
        expect(find.text('Ship it'), findsOneWidget);
        await app.elapse(const Duration(seconds: 4));
        expect(kind('ended'), findsOneWidget);
        expect(find.text('Ship it'), findsOneWidget);
      });
    }

    featureTest('an advertised goal action is sent, and the panel waits for '
        'the broker state', (f) async {
      final studio = f.network.add('http://studio.test:7734');
      final app = await openTranscript(
        f,
        const [],
        broker: studio,
        viewport: FeatureViewport.desktop,
      );
      app.socket(studio).emit({
        'kind': 'commands',
        'commands': [
          {'name': 'goal', 'kind': 'action'},
        ],
      });
      await app.liveAll(studio, [goal('active', 'Finish launch work')]);

      await app.tap(find.byKey(goalStrip));
      await app.tap(find.byKey(const Key('session-goal-pause')));

      final sent = app.framesSent(studio, 'command');
      expect(sent, hasLength(1));
      expect(sent.single['name'], 'goal');
      expect(sent.single['args'], 'pause');
      // The incoming goal-state stays authoritative.
      expect(find.byKey(const Key('session-goal-pause')), findsOneWidget);

      await app.liveAll(studio, [goal('paused', 'Finish launch work')]);
      expect(find.byKey(const Key('session-goal-resume')), findsOneWidget);
    });

    featureTest('goal controls fail closed when the command is not an '
        'advertised action', (f) async {
      final studio = f.network.add('http://studio.test:7734');
      final app = await openTranscript(
        f,
        const [],
        broker: studio,
        viewport: FeatureViewport.desktop,
      );
      app.socket(studio).emit({
        'kind': 'commands',
        'commands': [
          {'name': 'goal'},
        ],
      });
      await app.liveAll(studio, [goal('active', 'Read-only capability proof')]);

      await app.tap(find.byKey(goalStrip));
      final pause = app.tester.widget<OutlinedButton>(
        find.byKey(const Key('session-goal-pause')),
      );
      expect(pause.onPressed, isNull);
      expect(app.framesSent(studio, 'command'), isEmpty);
    });
  });

  group('background commands and agents', () {
    featureTest('a running agent shows its wall clock and input tokens, and '
        'both surfaces report the same status when it ends', (f) async {
      final studio = f.network.add('http://studio.test:7734');
      final now = DateTime.now().millisecondsSinceEpoch;
      final app = await openTranscript(
        f,
        [
          activity(
            'agent:review',
            'Review notifications',
            'running',
            startedAtMs: now - 5000,
            elapsedMs: 5000,
            extra: {
              'subtitle': 'reviewer',
              'tokens': {'input': 17500, 'output': 1200},
            },
          ),
        ],
        tool: 'claude',
        viewport: FeatureViewport.desktop,
        broker: studio,
      );
      await app.openKind('agents');
      expect(find.textContaining('17.5k tokens'), findsOneWidget);
      expect(find.text('Agent activity'), findsNothing);

      await app.live(
        studio,
        activity(
          'agent:review',
          'Review notifications',
          'done',
          elapsedMs: 7000,
        ),
      );
      // A terminal activity is not retired automatically: it stays until the
      // reader archives it, and both surfaces say so.
      expect(card('agent:review'), findsOneWidget);
      expect(says('ended', '1 done'), findsOneWidget);
      expect(find.text('Done'), findsOneWidget);
      expect(find.text('Running'), findsNothing);
    });

    featureTest('an archived background command comes back when it ends', (
      f,
    ) async {
      final studio = f.network.add('http://studio.test:7734');
      // The adapter stamps the same startedAtMs on a command's running and
      // terminal frames, so the fixture does too.
      final startedAtMs = DateTime.now().millisecondsSinceEpoch - 5000;
      final app = await openTranscript(
        f,
        [
          activity(
            'cmd:toolu_1',
            'Build the bundle',
            'running',
            kind: 'command',
            startedAtMs: startedAtMs,
          ),
        ],
        tool: 'claude',
        viewport: FeatureViewport.desktop,
        broker: studio,
      );
      // Dismissing a running command means "not now", not "never tell me".
      await app.openKind('commands');
      await app.tap(
        find.byKey(
          const ValueKey('session-live-state-dismiss-activity:cmd:toolu_1'),
        ),
      );
      expect(kind('commands'), findsNothing);

      await app.live(
        studio,
        activity(
          'cmd:toolu_1',
          'Build the bundle',
          'error',
          kind: 'command',
          startedAtMs: startedAtMs,
          elapsedMs: 7000,
          extra: {'exitCode': 1},
        ),
      );
      // The archive identity carries whether the work ended, so the terminal
      // frame returns the card once, carrying the outcome.
      expect(says('ended', '1 failed'), findsOneWidget);
    });
  });

  group('context meter and Status telemetry', () {
    Map<String, Object?> context(int used, int max) => {
      'type': 'metadata-update',
      'key': 'contextUsage',
      'value': {'used': used, 'max': max},
    };

    const tokens = {
      'type': 'token-count',
      'input': 10800000,
      'output': 212000,
      'cacheRead': 332792,
      'cacheWrite': 656,
    };

    List<Map<String, Object?>> telemetry() => [
      answerRow('Here is the answer.', key: 'a1'),
      tokens,
      context(90000, 100000),
      {'type': 'run-summary', 'status': 'done', 'totalRuntimeMs': 246000},
    ];

    featureTest('a reading shows in the composer; its metadata frame and the '
        'token lines leave no card', (f) async {
      final app = await openTranscript(
        f,
        telemetry(),
        viewport: FeatureViewport.desktop,
      );
      expect(
        find.byKey(const Key('session-context-meter-verbose')),
        findsOneWidget,
      );
      expect(find.text('90k / 100k'), findsOneWidget);
      expect(find.textContaining('Metadata update'), findsNothing);
      expect(find.textContaining('contextUsage'), findsNothing);
      expect(find.textContaining('Tokens:'), findsNothing);
      expect(
        find.byKey(const Key('transcript-token-count-line')),
        findsNothing,
      );
      expect(app.visibleText, contains('Here is the answer.'));
    });

    featureTest('without a reading the meter occupies nothing', (f) async {
      await openTranscript(
        f,
        [answerRow('Hi', key: 'a1')],
        viewport: FeatureViewport.desktop,
      );
      expect(
        find.byKey(const Key('session-context-meter-verbose')),
        findsNothing,
      );
      expect(find.byKey(const Key('session-context-meter-ring')), findsNothing);
    });

    // The shipped regression: a 0-1 vs 0-100 confusion inflated readings.
    final cases = <({int used, int max, String shown})>[
      (used: 1500, max: 200000, shown: '1%'),
      (used: 9230, max: 972800, shown: '1%'),
      (used: 74000, max: 200000, shown: '37%'),
      (used: 200000, max: 200000, shown: '100%'),
      (used: 260000, max: 200000, shown: '100%'),
    ];
    for (final c in cases) {
      featureTest('a ${c.used} of ${c.max} reading says ${c.shown}', (f) async {
        final app = await openTranscript(
          f,
          [context(c.used, c.max)],
          viewport: FeatureViewport.phone,
          deepLink: true,
        );
        await app.tap(find.byKey(const Key('session-context-meter-details')));
        expect(find.byType(AlertDialog), findsOneWidget);
        expect(find.textContaining(c.shown), findsWidgets);
      });
    }

    featureTest('the newest reading wins', (f) async {
      final studio = f.network.add('http://studio.test:7734');
      final app = await openTranscript(
        f,
        [context(10000, 200000)],
        broker: studio,
        viewport: FeatureViewport.desktop,
      );
      expect(find.text('10k / 200k'), findsOneWidget);
      await app.live(studio, context(150000, 200000));
      expect(find.text('150k / 200k'), findsOneWidget);
      expect(find.text('10k / 200k'), findsNothing);
    });

    featureTest('a first reading arriving at 390 dp takes a ring and does not '
        'grow the composer', (f) async {
      final studio = f.network.add('http://studio.test:7734');
      final app = await openTranscript(
        f,
        const [],
        broker: studio,
        viewport: FeatureViewport.phone,
        deepLink: true,
      );
      final composer = find.byKey(const Key('session-detail-composer'));
      final before = app.tester.getSize(composer).height;
      await app.live(studio, context(90000, 100000));
      expect(
        find.byKey(const Key('session-context-meter-ring')),
        findsOneWidget,
      );
      expect(
        find.byKey(const Key('session-context-meter-verbose')),
        findsNothing,
      );
      expect(app.tester.getSize(composer).height, before);
    });

    featureTest('Status holds the full token breakdown', (f) async {
      final app = await openTranscript(
        f,
        telemetry(),
        viewport: FeatureViewport.desktop,
      );
      await app.openStatus();
      expect(
        find.byKey(const Key('session-detail-telemetry-panel')),
        findsOneWidget,
      );
      expect(find.text('10.8M tokens'), findsOneWidget);
      expect(find.text('212k tokens'), findsOneWidget);
      expect(find.text('332.8k tokens'), findsOneWidget);
      expect(find.text('656 tokens'), findsOneWidget);
      expect(find.text('Session summary'), findsOneWidget);
      expect(find.text('Total tokens'), findsNothing);
      expect(find.textContaining('cache hit'), findsNothing);
    });

    featureTest('Status reports an empty state before any reading', (f) async {
      final app = await openTranscript(
        f,
        [answerRow('Hi', key: 'a1')],
        viewport: FeatureViewport.desktop,
      );
      await app.openStatus();
      expect(
        find.byKey(const Key('session-detail-telemetry-empty')),
        findsOneWidget,
      );
    });
  });
}
