// The one-time move out of the retired macOS sandbox container, against real
// files. The move is plain file work with injected paths, so it runs here; the
// macOS-only parts (path_provider's directories, the first unsandboxed launch,
// keychain prompts) are the physical pass in the client self-update spec.
@TestOn('linux || mac-os')
library;

import 'dart:convert';
import 'dart:io';

import 'package:cosyncing_client/src/platform/storage/macos_sandbox_migration.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;

void main() {
  late Directory base;
  late String home;
  late String support;
  late String handoff;
  late String container;

  setUp(() {
    base = Directory.systemTemp.createTempSync('cosy-sandbox-move-');
    home = p.join(base.path, 'home');
    support = p.join(
      home,
      'Library',
      'Application Support',
      'com.cosyncing.client',
    );
    handoff = p.join(home, '.cosyncing', 'client-pairing.json');
    container = p.join(
      home,
      'Library',
      'Containers',
      'com.cosyncing.client',
      'Data',
    );
  });
  tearDown(() => base.deleteSync(recursive: true));

  MacosSandboxMigration migration() => MacosSandboxMigration(
    home: home,
    support: support,
    handoffPath: handoff,
  );

  File write(String path, String text) => File(path)
    ..createSync(recursive: true)
    ..writeAsStringSync(text);

  String database(String directory, [String suffix = '']) =>
      p.join(directory, 'cosyncing_client.sqlite$suffix');

  test('copies the database and its journal once, moves a pending offer, '
      'and leaves the container as it was', () async {
    final documents = p.join(container, 'Documents');
    write(database(documents), 'servers, settings, drafts');
    write(database(documents, '-wal'), 'uncheckpointed pages');
    write(database(documents, '-shm'), 'index SQLite rebuilds');
    write(p.join(container, '.cosyncing', 'client-pairing.json'), 'offer');

    final first = await migration().run();
    expect(first.databaseDirectory, support);
    expect(first.outcome, 'database-copied');
    expect(
      File(database(support)).readAsStringSync(),
      'servers, settings, drafts',
    );
    expect(
      File(database(support, '-wal')).readAsStringSync(),
      'uncheckpointed pages',
    );
    expect(File(database(support, '-shm')).existsSync(), isFalse);
    expect(File(handoff).readAsStringSync(), 'offer');
    expect(
      File(p.join(container, '.cosyncing', 'client-pairing.json')).existsSync(),
      isFalse,
      reason: 'a one-use offer lives in one place',
    );
    // The container still opens for an older build.
    expect(
      File(database(documents)).readAsStringSync(),
      'servers, settings, drafts',
    );
    final marker =
        jsonDecode(
              File(
                p.join(support, 'sandbox-migration.json'),
              ).readAsStringSync(),
            )
            as Map<String, dynamic>;
    expect(marker['database'], 'database-copied');
    expect(marker['offer'], 'offer-moved');

    // Idempotent: the app's own writes since are never replaced.
    File(database(support)).writeAsStringSync('written after the move');
    write(database(documents), 'stale container copy');
    final second = await migration().run();
    expect(second.outcome, 'already-migrated');
    expect(
      File(database(support)).readAsStringSync(),
      'written after the move',
    );
  });

  test('a file already at the destination is set aside, never replaced, and '
      'a superseded offer is not left behind', () async {
    write(database(p.join(container, 'Documents')), 'container data');
    write(database(support), 'an earlier unsandboxed build');
    write(p.join(container, '.cosyncing', 'client-pairing.json'), 'old');
    write(p.join(container, '.cosyncing', 'client-pairing.json.claimed'), 'x');
    write(handoff, 'newer offer from this install');

    final result = await migration().run();
    expect(result.outcome, 'database-copied');
    expect(File(database(support)).readAsStringSync(), 'container data');
    final aside = Directory(support)
        .listSync()
        .whereType<File>()
        .where((file) => p.basename(file.path).contains('before-migration'))
        .single;
    expect(aside.readAsStringSync(), 'an earlier unsandboxed build');
    expect(File(handoff).readAsStringSync(), 'newer offer from this install');
    expect(
      Directory(p.join(container, '.cosyncing')).listSync(),
      isEmpty,
      reason: 'the superseded offer and its claim are removed',
    );
  });

  test('a fresh install has nothing to move and records it', () async {
    final result = await migration().run();
    expect(result.databaseDirectory, support);
    expect(result.outcome, 'no-database');
    expect(File(database(support)).existsSync(), isFalse);
    expect(File(handoff).existsSync(), isFalse);
    expect(
      File(p.join(support, 'sandbox-migration.json')).existsSync(),
      isTrue,
    );
  });

  test('an unreadable container opens a separate database and the next launch '
      'retries without losing either', () async {
    final uid = Process.runSync('id', ['-u']).stdout.toString().trim();
    if (uid == '0') {
      markTestSkipped('root reads any file; the refusal cannot be staged');
      return;
    }
    final documents = p.join(container, 'Documents');
    final source = write(database(documents), 'paired servers');
    expect(Process.runSync('chmod', ['000', source.path]).exitCode, 0);
    addTearDown(() => Process.runSync('chmod', ['600', source.path]));

    final failed = await migration().run();
    expect(failed.outcome, 'failed');
    expect(failed.databaseDirectory, p.join(support, 'unmigrated'));
    expect(File(database(support)).existsSync(), isFalse);
    expect(
      File(p.join(support, 'sandbox-migration.json')).existsSync(),
      isFalse,
    );
    expect(
      File(p.join(support, 'sandbox-migration.failed.json')).existsSync(),
      isTrue,
    );
    // This launch's own database, kept apart from where the copy belongs.
    write(database(failed.databaseDirectory), 'used while unmigrated');

    expect(Process.runSync('chmod', ['600', source.path]).exitCode, 0);
    final retried = await migration().run();
    expect(retried.outcome, 'database-copied');
    expect(File(database(support)).readAsStringSync(), 'paired servers');
    expect(
      File(database(p.join(support, 'unmigrated'))).readAsStringSync(),
      'used while unmigrated',
    );
  });
}
