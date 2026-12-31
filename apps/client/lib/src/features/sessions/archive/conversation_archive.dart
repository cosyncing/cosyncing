import 'dart:convert';

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/renderers/message_renderer_registry.dart';
import 'package:cosyncing_client/src/platform/storage/client_storage_location.dart';
import 'package:cosyncing_client/src/platform/storage/transcript_compression_stub.dart'
    if (dart.library.io) 'package:cosyncing_client/src/platform/storage/transcript_compression_io.dart';
import 'package:drift/drift.dart';
import 'package:drift_flutter/drift_flutter.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Rows of a page that is no longer replaced when messages follow it.
const int fullSavedPartRows = 50;

/// Longest text kept of one tool result.
const int maxSavedToolResultLength = 256 * 1024;

const int _maxPartBytes = 64 * 1024 * 1024;
const int _backgroundBytes = 64 * 1024;

/// Conversations with a match that one search shows.
const int maxSavedSearchConversations = 50;

/// Matches of one conversation that a search shows.
const int maxSavedSearchMatches = 20;

const int _searchBatchBytes = 4 * 1000 * 1000;
const int _excerptBefore = 40;
const int _excerptAfter = 160;

/// A message that holds the searched text.
typedef SavedMatch = ({String messageKey, bool mine, int? at, String excerpt});

/// A saved conversation with its newest matches; `count` counts all of them.
typedef SavedMatches = ({
  String scope,
  SessionDetailKey session,
  String title,
  int count,
  List<SavedMatch> matches,
});

/// How far a search over the saved conversations has come.
typedef SavedSearch = ({List<SavedMatches> found, int searched, bool done});

typedef _Text = ({String key, bool mine, int? at, String body});
typedef _Encoded = ({String rows, List<_Text> texts});

/// Database of whole conversations, separate from the app's own data.
///
/// Everything in it can be read again from a server, so a change of its shape
/// starts it anew instead of raising the version of the app's database.
final class ConversationDatabase extends GeneratedDatabase {
  /// Creates the database on [executor].
  ConversationDatabase(super.executor);

  /// Opens the database of this device.
  ConversationDatabase.defaults()
    : super(
        driftDatabase(
          name: 'cosyncing_conversations',
          native: conversationDatabaseOptions(),
        ),
      );

  static const _tables = {
    'conversations':
        'id INTEGER PRIMARY KEY, scope TEXT NOT NULL, tool TEXT NOT NULL, '
        'session TEXT NOT NULL, title TEXT NOT NULL, used_at INTEGER NOT NULL, '
        'changed_at INTEGER, bytes INTEGER NOT NULL DEFAULT 0, '
        'UNIQUE (scope, tool, session)',
    'parts':
        'conversation INTEGER NOT NULL, position INTEGER NOT NULL, '
        'end_cursor TEXT NOT NULL, older_cursor TEXT, '
        'row_count INTEGER NOT NULL, unfinished INTEGER NOT NULL, '
        'bytes INTEGER NOT NULL, rows TEXT NOT NULL, '
        'UNIQUE (conversation, position)',
    'texts':
        'conversation INTEGER NOT NULL, position INTEGER NOT NULL, '
        'message_key TEXT NOT NULL, mine INTEGER NOT NULL, at INTEGER, '
        'body TEXT NOT NULL',
  };

  @override
  Iterable<TableInfo<Table, Object?>> get allTables => const [];

  @override
  int get schemaVersion => 1;

  @override
  MigrationStrategy get migration => MigrationStrategy(
    onCreate: (_) => _start(),
    onUpgrade: (_, _, _) => _start(),
  );

  Future<void> _start() async {
    await customStatement('PRAGMA auto_vacuum = INCREMENTAL');
    for (final MapEntry(key: table, value: columns) in _tables.entries) {
      await customStatement('DROP TABLE IF EXISTS $table');
      await customStatement('CREATE TABLE $table ($columns)');
    }
    await customStatement(
      'CREATE INDEX texts_part ON texts (conversation, position)',
    );
  }
}

/// One saved page of a conversation, between two positions of its server.
@immutable
final class SavedPart {
  /// Creates a page.
  const SavedPart({required this.rows, required this.end, this.older});

  /// The messages, oldest first.
  final List<AgentMessage> rows;

  /// The server's position after the last message.
  final String end;

  /// The server's position before the first one; null at the beginning.
  final String? older;

  /// Whether a tool in it still runs, so that its result is yet to come.
  bool get unfinished => rows.any(
    (row) =>
        row.type == AgentMessageType.toolResult && row.raw['pending'] == true,
  );
}

/// What is saved of one conversation: an unbroken run of pages.
@immutable
final class SavedRun {
  const SavedRun._({
    required this.id,
    required this.end,
    required this.older,
    required this.bytes,
    required this.changedAt,
    required this.replaceNewest,
  });

  /// Row of the conversation.
  final int id;

  /// The server's position after the newest saved message.
  final String end;

  /// The server's position before the oldest one; null at the beginning.
  final String? older;

  /// Stored size.
  final int bytes;

  /// The session's last change when everything was saved; null before that.
  final int? changedAt;

  /// Whether the newest page is read again when messages follow it: it is
  /// short, or a tool in it was still running.
  final bool replaceNewest;
}

/// Whole conversations saved on this device, by server.
///
/// Pages are kept under the server's own positions. A position is bound to
/// the content before it, so a page stays right while messages are added, and
/// a server that rewrote the conversation refuses the position.
final class ConversationArchive {
  /// Creates the archive on [database].
  ConversationArchive(this.database);

  /// Its own database.
  final ConversationDatabase database;

  /// What is saved of [key], or null.
  Future<SavedRun?> find(String scope, SessionDetailKey key) async {
    final row = await database
        .customSelect(
          'SELECT c.id, c.bytes, c.changed_at, n.end_cursor, n.unfinished, '
          'n.row_count, o.older_cursor FROM conversations c '
          'JOIN parts n ON n.conversation = c.id AND n.position = '
          '(SELECT max(position) FROM parts WHERE conversation = c.id) '
          'JOIN parts o ON o.conversation = c.id AND o.position = '
          '(SELECT min(position) FROM parts WHERE conversation = c.id) '
          'WHERE c.scope = ? AND c.tool = ? AND c.session = ?',
          variables: _key(scope, key),
        )
        .getSingleOrNull();
    if (row == null) return null;
    return SavedRun._(
      id: row.read<int>('id'),
      end: row.read<String>('end_cursor'),
      older: row.readNullable<String>('older_cursor'),
      bytes: row.read<int>('bytes'),
      changedAt: row.readNullable<int>('changed_at'),
      replaceNewest:
          row.read<int>('unfinished') == 1 ||
          row.read<int>('row_count') < fullSavedPartRows,
    );
  }

  /// Begins [key] anew with its newest page. [usedAt] orders what goes first
  /// when room is needed.
  Future<void> start(
    String scope,
    SessionDetailKey key,
    SavedPart part, {
    required String title,
    required int usedAt,
  }) async {
    final saved = await _encode(part);
    await database.transaction(() async {
      await _delete('scope = ? AND tool = ? AND session = ?', [
        scope,
        key.tool,
        key.sessionId,
      ]);
      final id = await database.customInsert(
        'INSERT INTO conversations (scope, tool, session, title, used_at) '
        'VALUES (?, ?, ?, ?, ?)',
        variables: [
          ..._key(scope, key),
          Variable.withString(title),
          Variable.withInt(usedAt),
        ],
      );
      await _insert(id, 0, part, saved);
    });
  }

  /// Joins [part] to the newer or the older end of conversation [id]. False
  /// when it does not fit there: it was cleared, or another tab saved it.
  Future<bool> join(int id, SavedPart part, {required bool newer}) async {
    final saved = await _encode(part);
    return database.transaction(() async {
      final edge = await database
          .customSelect(
            'SELECT position, end_cursor, older_cursor FROM parts '
            'WHERE conversation = ? '
            'ORDER BY position ${newer ? 'DESC' : 'ASC'} LIMIT 1',
            variables: [Variable.withInt(id)],
          )
          .getSingleOrNull();
      if (edge == null) return false;
      final fits = newer
          ? edge.read<String>('end_cursor') == part.older
          : edge.readNullable<String>('older_cursor') == part.end;
      if (!fits) return false;
      final position = edge.read<int>('position') + (newer ? 1 : -1);
      await _insert(id, position, part, saved);
      return true;
    });
  }

  /// Removes the newest page of [id], and the conversation with its last one.
  Future<void> dropNewest(int id) => database.transaction(() async {
    const newest = '(SELECT max(position) FROM parts WHERE conversation = ?1)';
    await database.customStatement(
      'UPDATE conversations SET changed_at = NULL, bytes = bytes - '
      '(SELECT bytes FROM parts WHERE conversation = ?1 AND position = '
      '$newest) WHERE id = ?1',
      [id],
    );
    for (final table in ['texts', 'parts']) {
      await database.customStatement(
        'DELETE FROM $table WHERE conversation = ?1 AND position = $newest',
        [id],
      );
    }
    await database.customStatement(
      'DELETE FROM conversations WHERE id = ?1 AND NOT EXISTS '
      '(SELECT 1 FROM parts WHERE conversation = ?1)',
      [id],
    );
  });

  /// Records the present [title] and use of [id], and with [changedAt] that
  /// everything up to that change of the session is saved.
  Future<void> note(
    int id, {
    required String title,
    required int usedAt,
    int? changedAt,
  }) => database.customStatement(
    'UPDATE conversations SET title = ?, used_at = max(used_at, ?), '
    'changed_at = ? WHERE id = ?',
    [title, usedAt, changedAt, id],
  );

  /// Removes one conversation.
  Future<void> remove(String scope, SessionDetailKey key) => _remove(
    'scope = ? AND tool = ? AND session = ?',
    [scope, key.tool, key.sessionId],
  );

  /// Removes everything of the server [profileId], at any of its addresses.
  Future<void> removeProfile(String profileId) => _removeScopes(
    (scope) => RosterSource.storageKeyBelongsToProfile(scope, profileId),
  );

  /// Removes what belongs to none of [scopes], the servers in the list.
  Future<void> keepScopes(Set<String> scopes) =>
      _removeScopes((scope) => !scopes.contains(scope));

  /// Removes everything and returns how many conversations there were.
  Future<int> clear() async {
    final (:count, bytes: _) = await measure();
    await _remove('TRUE', const []);
    return count;
  }

  /// Number and stored size of the conversations.
  Future<({int count, int bytes})> measure() async {
    final row = await database
        .customSelect(
          'SELECT count(*) AS n, coalesce(sum(bytes), 0) AS bytes '
          'FROM conversations',
        )
        .getSingle();
    return (count: row.read<int>('n'), bytes: row.read<int>('bytes'));
  }

  /// Removes the conversations used longest ago until [limit] is kept, never
  /// one of [keep].
  Future<void> fit(
    int limit, {
    required String scope,
    required Set<SessionDetailKey> keep,
  }) async {
    var (count: _, :bytes) = await measure();
    if (bytes <= limit) return;
    final rows = await database
        .customSelect(
          'SELECT id, scope, tool, session, bytes FROM conversations '
          'ORDER BY used_at, id',
        )
        .get();
    final ids = <int>[];
    for (final row in rows) {
      if (bytes <= limit) break;
      final key = SessionDetailKey(
        tool: row.read<String>('tool'),
        sessionId: row.read<String>('session'),
      );
      if (row.read<String>('scope') == scope && keep.contains(key)) continue;
      ids.add(row.read<int>('id'));
      bytes -= row.read<int>('bytes');
    }
    if (ids.isNotEmpty) await _remove('id IN (${ids.join(',')})', const []);
  }

  /// Whether a conversation last used at [usedAt] would be the next to go.
  Future<bool> tooOldFor(int limit, int usedAt) async {
    final (count: _, :bytes) = await measure();
    if (bytes < limit * 9 ~/ 10) return false;
    final row = await database
        .customSelect('SELECT min(used_at) AS oldest FROM conversations')
        .getSingle();
    return usedAt <= (row.readNullable<int>('oldest') ?? 0);
  }

  /// The newest saved page of [key], or null.
  Future<SavedPart?> newest(String scope, SessionDetailKey key) async {
    final row = await _part(scope, key, 'ORDER BY p.position DESC');
    return row == null ? null : _read(row);
  }

  /// The messages of [key] before the position [cursor], or before the
  /// message [first] when no page ends there; null when neither is saved.
  /// [ahead] messages without a key of their own precede [first].
  Future<SavedPart?> before(
    String scope,
    SessionDetailKey key,
    String cursor, {
    String? first,
    int ahead = 0,
  }) async {
    final exact = await _part(scope, key, 'AND p.end_cursor = ?', [cursor]);
    if (exact != null) return _read(exact);
    if (first == null) return null;
    int? below;
    while (true) {
      final row = below == null
          ? await _part(scope, key, 'ORDER BY p.position DESC')
          : await _part(
              scope,
              key,
              'AND p.position < ? ORDER BY p.position DESC',
              [below],
            );
      if (row == null) return null;
      final part = await _read(row);
      final at = part.rows.indexWhere(
        (message) => stableTranscriptMessageKey(message) == first,
      );
      if (at >= 0) {
        final stop = at - ahead;
        return SavedPart(
          rows: stop > 0 ? part.rows.sublist(0, stop) : const [],
          end: cursor,
          older: part.older,
        );
      }
      below = row.read<int>('position');
    }
  }

  /// The saved page of [key] with the message [messageKey], or null.
  Future<SavedPart?> holding(
    String scope,
    SessionDetailKey key,
    String messageKey,
  ) async {
    final row = await _part(
      scope,
      key,
      'AND p.position = (SELECT max(position) FROM texts '
      'WHERE conversation = c.id AND message_key = ?)',
      [messageKey],
    );
    return row == null ? null : _read(row);
  }

  /// Which of [keys], messages of [key], are saved before [messageKey].
  Future<Set<String>> savedBefore(
    String scope,
    SessionDetailKey key,
    String messageKey,
    Iterable<String> keys,
  ) async {
    final rows = await database
        .customSelect(
          'SELECT t.message_key FROM texts t '
          'JOIN conversations c ON c.id = t.conversation '
          'JOIN texts m ON m.conversation = c.id AND m.message_key = ?4 '
          'WHERE c.scope = ?1 AND c.tool = ?2 AND c.session = ?3 '
          'AND (t.position, t.rowid) < (m.position, m.rowid) '
          'AND t.message_key IN (SELECT value FROM json_each(?5))',
          variables: [
            ..._key(scope, key),
            Variable.withString(messageKey),
            Variable.withString(jsonEncode(keys.toList())),
          ],
        )
        .get();
    return {for (final row in rows) row.read<String>('message_key')};
  }

  /// Looks for [text] in the conversations of [scopes], the one used last
  /// first, and tells after each few of them what it has found.
  Stream<SavedSearch> search(String text, Set<String> scopes) async* {
    final conversations = await database
        .customSelect(
          'SELECT id, scope, tool, session, title, bytes FROM conversations '
          'WHERE scope IN (SELECT value FROM json_each(?)) '
          'ORDER BY used_at DESC, id DESC',
          variables: [Variable.withString(jsonEncode(scopes.toList()))],
        )
        .get();
    // SQLite folds the case of ASCII letters only.
    final lower = text.toLowerCase();
    final forms = {
      text,
      lower,
      text.toUpperCase(),
      lower.replaceFirstMapped(RegExp('.'), (first) => first[0]!.toUpperCase()),
    }.toList();
    final variables = [for (final form in forms) Variable.withString(form)];
    String either(String Function(String form) condition) => [
      for (var index = 1; index <= forms.length; index++) condition('?$index'),
    ].join(' OR ');
    final holds = either((form) => 'instr(lower(body), lower($form)) > 0');
    final place = [
      for (var index = 1; index <= forms.length; index++)
        'nullif(instr(lower(t.body), lower(?$index)), 0)',
      '1',
    ].join(', ');
    final length = _excerptBefore + text.runes.length + _excerptAfter;

    final found = <SavedMatches>[];
    var next = 0;
    while (next < conversations.length &&
        found.length < maxSavedSearchConversations) {
      final batch = <int, QueryRow>{};
      var bytes = 0;
      while (next < conversations.length && bytes < _searchBatchBytes) {
        final row = conversations[next++];
        batch[row.read<int>('id')] = row;
        bytes += row.read<int>('bytes');
      }
      final rows = await database
          .customSelect(
            'SELECT m.conversation, m.total, t.message_key, t.mine, t.at, '
            'length(t.body) AS length, coalesce($place) AS place, '
            'substr(t.body, max(1, coalesce($place) - $_excerptBefore), '
            '$length) AS excerpt FROM '
            '(SELECT rowid AS id, conversation, '
            'row_number() OVER newest AS place, '
            'count(*) OVER (PARTITION BY conversation) AS total '
            'FROM texts WHERE conversation IN (${batch.keys.join(',')}) '
            'AND ($holds) WINDOW newest AS '
            '(PARTITION BY conversation ORDER BY position DESC, rowid DESC)) '
            'm JOIN texts t ON t.rowid = m.id '
            'WHERE m.place <= $maxSavedSearchMatches ORDER BY m.place',
            variables: variables,
          )
          .get();
      final matches = <int, List<SavedMatch>>{};
      final counts = <int, int>{};
      for (final row in rows) {
        final id = row.read<int>('conversation');
        counts[id] = row.read<int>('total');
        final from = row.read<int>('place') - _excerptBefore;
        final excerpt = row.read<String>('excerpt');
        final cut = (from < 1 ? 1 : from) + length <= row.read<int>('length');
        (matches[id] ??= []).add((
          messageKey: row.read<String>('message_key'),
          mine: row.read<int>('mine') == 1,
          at: row.readNullable<int>('at'),
          excerpt: '${from > 1 ? '…' : ''}$excerpt${cut ? '…' : ''}',
        ));
      }
      for (final MapEntry(key: id, value: row) in batch.entries) {
        final hits = matches[id];
        if (hits == null) continue;
        found.add((
          scope: row.read<String>('scope'),
          session: SessionDetailKey(
            tool: row.read<String>('tool'),
            sessionId: row.read<String>('session'),
          ),
          title: row.read<String>('title'),
          count: counts[id]!,
          matches: hits,
        ));
      }
      yield (
        found: found.take(maxSavedSearchConversations).toList(),
        searched: next,
        done: false,
      );
    }
    yield (
      found: found.take(maxSavedSearchConversations).toList(),
      searched: next,
      done: true,
    );
  }

  Future<QueryRow?> _part(
    String scope,
    SessionDetailKey key,
    String clause, [
    List<Object> arguments = const [],
  ]) => database
      .customSelect(
        'SELECT p.* FROM parts p JOIN conversations c ON c.id = p.conversation '
        'WHERE c.scope = ? AND c.tool = ? AND c.session = ? $clause LIMIT 1',
        variables: [
          ..._key(scope, key),
          for (final value in arguments) Variable(value),
        ],
      )
      .getSingleOrNull();

  Future<SavedPart> _read(QueryRow row) async {
    final stored = row.read<String>('rows');
    return SavedPart(
      rows: stored.length >= _backgroundBytes
          ? await compute(_decode, stored)
          : _decode(stored),
      end: row.read<String>('end_cursor'),
      older: row.readNullable<String>('older_cursor'),
    );
  }

  static List<AgentMessage> _decode(String stored) => [
    for (final row
        in jsonDecode(expandTranscript(stored, _maxPartBytes)) as List<Object?>)
      AgentMessage.fromJson(row! as Map<String, dynamic>),
  ];

  static Future<_Encoded> _encode(
    SavedPart part,
  ) async {
    final rows = [for (final message in part.rows) _savedRow(message)];
    var bytes = 0;
    for (final row in rows) {
      bytes += estimatedAgentMessageDecodedBytes(row);
    }
    return (
      rows: bytes >= _backgroundBytes
          ? await compute(_pack, rows)
          : _pack(rows),
      texts: [
        for (final message in part.rows)
          if (conversationMessageText(message) case final String body
              when body.trim().isNotEmpty)
            if (stableTranscriptMessageKey(message) case final String key)
              (
                key: key,
                mine: message.type == AgentMessageType.userMessage,
                at: message.timestamp,
                body: body,
              ),
      ],
    );
  }

  static String _pack(List<AgentMessage> rows) {
    final json = jsonEncode([for (final row in rows) row.raw]);
    return compressTranscript(json, utf8.encode(json).length);
  }

  /// A long tool result is shortened: it is read far less often than it
  /// would push whole conversations out.
  static AgentMessage _savedRow(AgentMessage message) {
    final result = message.raw['result'];
    if (message.type != AgentMessageType.toolResult ||
        estimatedAgentMessageDecodedBytes(message) <=
            2 * maxSavedToolResultLength) {
      return message;
    }
    return AgentMessage.fromJson({
      for (final field in const [
        'type',
        'id',
        'key',
        'callId',
        'timestamp',
        'toolName',
        'title',
        'path',
        'isError',
      ])
        if (message.raw.containsKey(field)) field: message.raw[field],
      if (result is String)
        'result': result.length > maxSavedToolResultLength
            ? result.substring(0, maxSavedToolResultLength)
            : result,
      'truncated': true,
    });
  }

  Future<void> _insert(
    int id,
    int position,
    SavedPart part,
    _Encoded saved,
  ) async {
    var bytes = saved.rows.length;
    for (final text in saved.texts) {
      bytes += text.body.length;
    }
    await database.customStatement(
      'INSERT INTO parts (conversation, position, end_cursor, older_cursor, '
      'row_count, unfinished, bytes, rows) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [
        id,
        position,
        part.end,
        part.older,
        part.rows.length,
        if (part.unfinished) 1 else 0,
        bytes,
        saved.rows,
      ],
    );
    await database.batch((batch) {
      for (final text in saved.texts) {
        batch.customStatement(
          'INSERT INTO texts (conversation, position, message_key, mine, at, '
          'body) VALUES (?, ?, ?, ?, ?, ?)',
          [
            id,
            position,
            text.key,
            if (text.mine) 1 else 0,
            text.at,
            text.body,
          ],
        );
      }
    });
    await database.customStatement(
      'UPDATE conversations SET bytes = bytes + ? WHERE id = ?',
      [bytes, id],
    );
  }

  Future<void> _removeScopes(bool Function(String scope) matches) async {
    final rows = await database
        .customSelect('SELECT DISTINCT scope FROM conversations')
        .get();
    for (final row in rows) {
      final scope = row.read<String>('scope');
      if (matches(scope)) await _remove('scope = ?', [scope]);
    }
  }

  Future<void> _remove(String where, List<Object?> arguments) async {
    await database.transaction(() => _delete(where, arguments));
    await database.customStatement('PRAGMA incremental_vacuum');
  }

  Future<void> _delete(String where, List<Object?> arguments) async {
    for (final table in ['texts', 'parts']) {
      await database.customStatement(
        'DELETE FROM $table WHERE conversation IN '
        '(SELECT id FROM conversations WHERE $where)',
        arguments,
      );
    }
    await database.customStatement(
      'DELETE FROM conversations WHERE $where',
      arguments,
    );
  }

  static List<Variable<Object>> _key(String scope, SessionDetailKey key) => [
    Variable.withString(scope),
    Variable.withString(key.tool),
    Variable.withString(key.sessionId),
  ];
}

/// The conversations saved on this device. Null where the app did not provide
/// a place for them: then nothing is saved.
final conversationArchiveProvider = Provider<ConversationArchive?>((_) => null);

/// Opens this device's own archive. The app installs it when it starts.
///
/// Browsers have none: most would hold the whole database in memory, and the
/// app does not load there without its server anyway.
ConversationArchive? openConversationArchive(Ref ref) {
  if (kIsWeb) return null;
  final database = ConversationDatabase.defaults();
  ref.onDispose(database.close);
  return ConversationArchive(database);
}
