import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/sessions/archive/conversation_archive.dart';
import 'package:cosyncing_client/src/features/sessions/archive/conversation_saver.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_connection.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:drift/native.dart';
import 'package:flutter_test/flutter_test.dart';

import '../../../../support/session_detail_controller_test_harness.dart';

const _scope = 'home@http%3A%2F%2Fserver%3A7734#1';
const _key = SessionDetailKey(tool: 'codex', sessionId: 'long');

/// A server with one conversation. Its positions hold as long as the
/// messages before them are the same.
class _Server {
  _Server(int count) {
    add(count);
  }

  List<Map<String, dynamic>> rows = [];
  final List<String> asked = [];
  int connections = 0;
  void Function()? onPage;

  void add(int count) {
    for (var i = 0; i < count; i++) {
      final number = rows.length + 1;
      rows.add({
        'type': number.isOdd ? 'user-message' : 'model-output',
        'key': 'm$number',
        'text': 'Message $number',
      });
    }
  }

  String position(int before) => [
    before,
    Object.hashAll([for (final row in rows.take(before)) row['text']]),
  ].join(':');

  int? find(String position) {
    final before = int.parse(position.split(':').first);
    return before <= rows.length && this.position(before) == position
        ? before
        : null;
  }

  SessionDetailConnection connect() {
    connections++;
    return _Line(this);
  }
}

class _Line extends FakeSessionDetailConnection
    implements SessionHistoryNavigationConnection {
  _Line(this.server);

  final _Server server;

  @override
  Future<void> connect() async {
    await super.connect();
    final total = server.rows.length;
    emitEvent(
      HistoryWireEvent(
        reset: true,
        messages: [
          for (final row in server.rows.skip(total > 100 ? total - 100 : 0))
            AgentMessage.fromJson(row),
        ],
        endCursor: server.position(total),
        newerHistory: true,
      ),
    );
  }

  @override
  Future<void> requestHistoryPage({
    required String cursor,
    int? limit,
    String? clientMessageId,
  }) async {
    server.asked.add('before ${cursor.split(':').first}');
    server.onPage?.call();
    final stop = server.find(cursor);
    final start = stop == null || stop < limit! ? 0 : stop - limit;
    _answer(clientMessageId!, start, stop, next: start, more: start > 0);
  }

  @override
  Future<void> requestNewerHistoryPage({
    required String cursor,
    String? until,
    int? limit,
    String? clientMessageId,
  }) async {
    server.asked.add('after ${cursor.split(':').first}');
    server.onPage?.call();
    final start = server.find(cursor);
    final end = server.find(until!)!;
    final stop = start == null || start + limit! > end ? end : start + limit;
    _answer(
      clientMessageId!,
      start,
      stop,
      next: stop,
      more: stop < end,
      newer: true,
    );
  }

  void _answer(
    String id,
    int? start,
    int? stop, {
    required int next,
    required bool more,
    bool newer = false,
  }) => emitEvent(
    start == null || stop == null
        ? NackWireEvent(
            code: 'HISTORY_CURSOR_DIVERGED',
            message: 'The conversation was rewritten.',
            clientMessageId: id,
          )
        : HistoryPageWireEvent(
            messages: [
              for (final row in server.rows.sublist(start, stop))
                AgentMessage.fromJson(row),
            ],
            cursor: more || newer ? server.position(next) : null,
            hasMore: more,
            endOfHistory: !more,
            isNewer: newer,
            clientMessageId: id,
          ),
  );

  @override
  Future<bool> requestHistoryRefresh({
    required String cursor,
    required String clientMessageId,
    int? limit,
  }) async => false;

  @override
  Future<void> restartAttach() async {}
}

void main() {
  late ConversationArchive archive;

  setUp(() {
    archive = ConversationArchive(
      ConversationDatabase(NativeDatabase.memory()),
    );
  });
  tearDown(() => archive.database.close());

  Future<SavingOutcome> save(
    _Server server, {
    int? changedAt,
    SessionDetailKey key = _key,
    bool Function()? wanted,
    int largest = 1 << 30,
  }) async {
    final (
      outcome,
      _,
    ) = await ConversationSaver(archive, shortestRest: Duration.zero).save(
      scope: _scope,
      key: key,
      title: 'Long one',
      changedAt: changedAt ?? server.rows.length,
      usedAt: changedAt ?? server.rows.length,
      largest: largest,
      connect: server.connect,
      wanted: wanted ?? () => true,
    );
    return outcome;
  }

  /// Everything saved, read from the end to the beginning.
  Future<List<String>> texts([SessionDetailKey key = _key]) async {
    final pages = <List<String>>[];
    var part = await archive.newest(_scope, key);
    while (part != null) {
      pages.insert(0, [for (final row in part.rows) row.raw['text'] as String]);
      final older = part.older;
      part = older == null ? null : await archive.before(_scope, key, older);
    }
    return pages.expand((page) => page).toList();
  }

  List<String> expected(int count) => [
    for (var i = 1; i <= count; i++) 'Message $i',
  ];

  test('a conversation is saved whole, then only what is new', () async {
    final server = _Server(260);
    expect(await save(server), SavingOutcome.complete);
    expect(server.asked, ['before 260', 'before 160', 'before 60']);
    expect(await texts(), expected(260));

    // Nothing changed: the server is not even connected to.
    server.asked.clear();
    expect(await save(server), SavingOutcome.complete);
    expect(server.connections, 1);
    expect(server.asked, isEmpty);

    server.add(130);
    expect(await save(server), SavingOutcome.complete);
    expect(server.asked, ['after 260', 'after 360']);
    expect(await texts(), expected(390));

    // A short newest page is read again, so pages do not stay tiny.
    server
      ..asked.clear()
      ..add(5);
    expect(await save(server), SavingOutcome.complete);
    expect(server.asked, ['after 360']);
    expect(await texts(), expected(395));
  });

  test('a page with a tool that still ran is read again', () async {
    final server = _Server(99)
      ..rows.add({
        'type': 'tool-result',
        'callId': 'build',
        'historySlot': true,
        'pending': true,
        'text': 'running',
      });
    await save(server);
    // The place of the result is reserved: its position stays the same.
    server
      ..rows.last = {...server.rows.last, 'pending': false}
      ..asked.clear()
      ..add(1);
    expect(await save(server), SavingOutcome.complete);
    expect(server.asked, ['before 101', 'before 1']);
    final newest = await archive.newest(_scope, _key);
    expect(newest!.unfinished, isFalse);
  });

  test('a rewritten conversation is read anew', () async {
    final server = _Server(150);
    await save(server);
    server
      ..rows[20] = {...server.rows[20], 'text': 'Edited'}
      ..add(1);
    expect(await save(server), SavingOutcome.complete);
    expect(await texts(), [
      for (final row in server.rows) row['text'],
    ]);
  });

  test('an interrupted save goes on where it stopped', () async {
    final server = _Server(350);
    server.onPage = () {
      if (server.asked.length == 2) server.onPage = null;
    };
    expect(
      await save(server, wanted: () => server.asked.length < 2),
      SavingOutcome.interrupted,
    );
    server.asked.clear();
    expect(await save(server), SavingOutcome.complete);
    expect(server.asked, ['before 150', 'before 50']);
    expect(await texts(), expected(350));
  });

  test('messages are found from the middle of a saved page', () async {
    final server = _Server(260);
    await save(server);
    // The list on screen begins at message 121, where no page ends.
    final part = await archive.before(
      _scope,
      _key,
      server.position(120),
      first: 'model-output:key:m122',
      ahead: 1,
    );
    expect(part!.rows.first.raw['text'], 'Message 61');
    expect(part.rows.last.raw['text'], 'Message 120');
    expect(part.older, server.position(60));
    expect(
      await archive.before(_scope, _key, server.position(3), first: 'gone'),
      isNull,
    );
  });

  test('the conversations used longest ago make room', () async {
    SessionDetailKey key(int i) =>
        SessionDetailKey(tool: 'codex', sessionId: 's$i');
    for (var i = 1; i <= 4; i++) {
      await save(_Server(100), key: key(i), changedAt: i);
    }
    final (:count, :bytes) = await archive.measure();
    expect(count, 4);
    // Room for two and a half: the second goes, the first is on screen.
    await archive.fit(bytes * 5 ~/ 8, scope: _scope, keep: {key(1)});
    expect(
      [for (var i = 1; i <= 4; i++) await archive.find(_scope, key(i)) != null],
      [true, false, false, true],
    );
    expect(await archive.tooOldFor(bytes ~/ 2, 1), isTrue);
    expect(await archive.tooOldFor(bytes, 1), isFalse);

    await archive.keepScopes({'other'});
    expect((await archive.measure()).count, 0);
    expect(
      await archive.database
          .customSelect('SELECT count(*) AS n FROM texts')
          .map((row) => row.read<int>('n'))
          .getSingle(),
      0,
    );
  });

  test('a search finds messages, newest conversation first', () async {
    const other = SessionDetailKey(tool: 'claude', sessionId: 'other');
    final long = _Server(150);
    long.rows[9]['text'] = '${'a ' * 60}Überprüfe 100% of_it${' b' * 200}';
    await save(long);
    await save(
      _Server(0)
        ..rows.addAll([
          {'type': 'user-message', 'key': 'x1', 'text': 'überprüfe das'},
          {'type': 'model-output', 'key': 'x2', 'text': 'Überprüfe 1000 of it'},
        ]),
      key: other,
      changedAt: 200,
    );
    Future<SavedSearch> search(String text, [String scope = _scope]) =>
        archive.search(text, {scope}).last;

    final all = await search('ÜBERPRÜFE');
    expect((all.searched, all.done), (2, true));
    expect([for (final found in all.found) found.session], [other, _key]);
    expect(
      [for (final match in all.found.first.matches) match.messageKey],
      ['model-output:key:x2', 'user-message:key:x1'],
    );
    final excerpt = all.found.last.matches.single.excerpt;
    expect(excerpt, startsWith('…'));
    expect(excerpt, contains('Überprüfe 100% of_it'));
    expect(excerpt, endsWith('…'));
    expect(excerpt.length, lessThan(220));

    // Nothing in the text stands for something else.
    expect((await search('100% of_it')).found.single.session, _key);

    final many = (await search('message')).found.single;
    expect((many.count, many.matches.length), (149, maxSavedSearchMatches));
    expect(many.matches.first.excerpt, 'Message 150');
    expect((await search('message', 'elsewhere')).searched, 0);

    final part = await archive.holding(_scope, _key, 'model-output:key:m40');
    expect(part!.rows.any((row) => row.raw['text'] == 'Message 40'), isTrue);
    expect(
      await archive.savedBefore(_scope, _key, 'model-output:key:m40', [
        'user-message:key:m39',
        'user-message:key:m41',
        'user-message:key:gone',
      ]),
      {'user-message:key:m39'},
    );
  });

  test('a long tool result is shortened', () async {
    final server = _Server(1)
      ..rows.add({
        'type': 'tool-result',
        'callId': 'log',
        'toolName': 'Bash',
        'result': 'x' * (3 * maxSavedToolResultLength),
      });
    await save(server);
    final row = (await archive.newest(_scope, _key))!.rows.last;
    expect(row.raw['result'], hasLength(maxSavedToolResultLength));
    expect((row.raw['toolName'], row.raw['truncated']), ('Bash', true));
  });
}
