import 'dart:convert';
import 'dart:io';

import 'package:path/path.dart' as p;

/// Where this launch keeps its database, and what the move decided.
final class ClientStorageLocation {
  /// Creates a location.
  const ClientStorageLocation(this.databaseDirectory, {this.outcome});

  /// Directory holding `cosyncing_client.sqlite`.
  final String databaseDirectory;

  /// Typed result of the container move, when one ran.
  final String? outcome;
}

/// Moves the data a sandboxed macOS build kept in its container to where the
/// unsandboxed build looks, once, before anything opens it.
///
/// Builds up to the sandbox removal ran with `$HOME` rewritten to
/// `~/Library/Containers/<bundle id>/Data`. What lived there and matters:
///
/// - the database (`Documents/cosyncing_client.sqlite` with its `-wal` and
///   `-journal`): saved servers, settings, drafts, transcripts, outboxes. It
///   moves to Application Support, never to the user's own `~/Documents`;
/// - an installer pairing offer not yet redeemed
///   (`.cosyncing/client-pairing.json` and its `.claimed` form), which moves
///   to the handoff path the unsandboxed build reads.
///
/// Credentials are not here: they are login-keychain items, which the sandbox
/// never moved, so they need no copy.
///
/// Nothing is deleted except a pairing offer already superseded by a newer
/// one. The container stays as it was, so an older build still opens its own
/// data. Anything already at the destination that is not a completed copy is
/// set aside beside it, not replaced. A failed move opens this launch on a
/// separate database and is retried next launch, so an empty database never
/// takes the place the copy belongs in.
final class MacosSandboxMigration {
  /// Creates the move for [home] into [support].
  MacosSandboxMigration({
    required this.home,
    required this.support,
    required this.handoffPath,
    this.bundleId = 'com.cosyncing.client',
    DateTime Function()? now,
  }) : _now = now ?? DateTime.now;

  /// The real home directory.
  final String home;

  /// Application Support for this bundle: the database's new directory.
  final String support;

  /// Where the unsandboxed build reads an installer pairing offer, if known.
  final String? handoffPath;

  /// The client's bundle identifier, which names its container.
  final String bundleId;
  final DateTime Function() _now;

  /// The database file name drift uses for this app.
  static const databaseName = 'cosyncing_client.sqlite';

  /// The retired container's data directory.
  String get container =>
      p.join(home, 'Library', 'Containers', bundleId, 'Data');

  /// Written last; its presence means the move is complete.
  String get marker => p.join(support, 'sandbox-migration.json');

  /// Where a launch runs while the move is incomplete.
  String get fallback => p.join(support, 'unmigrated');

  /// Runs the move if it has not completed, under a lock that a crashed
  /// process releases.
  Future<ClientStorageLocation> run() async {
    Directory(support).createSync(recursive: true);
    final lock = await File(
      p.join(support, 'sandbox-migration.lock'),
    ).open(mode: FileMode.write);
    try {
      await lock.lock(FileLock.blockingExclusive);
      if (File(marker).existsSync()) {
        return ClientStorageLocation(support, outcome: 'already-migrated');
      }
      try {
        final database = _database();
        final offer = _offer();
        _writeJson(marker, {
          'schemaVersion': 1,
          'completedAt': _now().toUtc().toIso8601String(),
          'container': container,
          'database': database,
          'offer': offer,
        });
        return ClientStorageLocation(support, outcome: database);
      } on Object catch (error) {
        try {
          _writeJson(p.join(support, 'sandbox-migration.failed.json'), {
            'schemaVersion': 1,
            'failedAt': _now().toUtc().toIso8601String(),
            'error': error is FileSystemException
                ? '${error.message}: ${error.osError?.message ?? ''}'
                : error.runtimeType.toString(),
          });
        } on Object {
          // The retry next launch does not depend on this record.
        }
        Directory(fallback).createSync(recursive: true);
        return ClientStorageLocation(fallback, outcome: 'failed');
      }
    } finally {
      // Closing releases the lock.
      await lock.close();
    }
  }

  String _database() {
    final source = p.join(container, 'Documents', databaseName);
    if (!File(source).existsSync()) return 'no-database';
    final target = p.join(support, databaseName);
    final stamp = _now().toUtc().microsecondsSinceEpoch;
    // A file here was never opened by this build without the marker, but it
    // may be another build's data: keep it, under a name nothing opens.
    for (final suffix in const ['', '-wal', '-shm', '-journal']) {
      final existing = File('$target$suffix');
      if (existing.existsSync()) {
        existing.renameSync('$target$suffix.before-migration-$stamp');
      }
    }
    // The journals first and the database last: the database file appearing
    // under its own name is the commit point. `-shm` is rebuilt by SQLite.
    for (final suffix in const ['-wal', '-journal', '']) {
      final from = File('$source$suffix');
      if (!from.existsSync()) continue;
      final temporary = '$target$suffix.migrating';
      from.copySync(temporary);
      if (File(temporary).lengthSync() != from.lengthSync()) {
        throw FileSystemException('database copy is incomplete', temporary);
      }
      File(temporary).renameSync('$target$suffix');
    }
    return 'database-copied';
  }

  String _offer() {
    final destination = handoffPath;
    final source = p.join(container, '.cosyncing', 'client-pairing.json');
    final pending = [
      for (final suffix in const ['', '.claimed'])
        if (File('$source$suffix').existsSync()) suffix,
    ];
    if (pending.isEmpty) return 'no-offer';
    if (destination == null) return 'offer-left';
    final newer = const [
      '',
      '.claimed',
    ].any((suffix) => File('$destination$suffix').existsSync());
    if (newer) {
      // A one-use credential must not outlive the offer that replaced it.
      for (final suffix in pending) {
        File('$source$suffix').deleteSync();
      }
      return 'offer-superseded';
    }
    Directory(p.dirname(destination)).createSync(recursive: true);
    for (final suffix in pending) {
      final from = File('$source$suffix');
      try {
        from.renameSync('$destination$suffix');
      } on FileSystemException {
        from
          ..copySync('$destination$suffix')
          ..deleteSync();
      }
    }
    return 'offer-moved';
  }

  void _writeJson(String path, Map<String, Object?> value) {
    File('$path.${_now().microsecondsSinceEpoch}')
      ..writeAsStringSync(jsonEncode(value), flush: true)
      ..renameSync(path);
  }
}
