import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:broker_client_flutter/broker_client_flutter.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_notification_hooks.dart';
import 'package:cosyncing_client/src/local/app_database.dart';
import 'package:cosyncing_client/src/platform/clock/app_clock.dart';
import 'package:cosyncing_client/src/platform/update/android_client_update.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// App setting holding the one Android update operation.
const String androidUpdateOperationSettingKey = 'updates.android.v1';

/// Phases while the update can still change on its own.
const _activePhases = {
  'downloading',
  'ready-to-install',
  'opening-installer',
  'permission-required',
  'installer-launched',
};

/// One Android update the user started, kept across process death.
///
/// Android ends the app to install a new build and may end it at any other
/// time, so the outcome is never inferred from memory: the installed
/// versionCode decides whether the target is installed, and the process that
/// recorded an unfinished phase decides whether that phase can still be live.
final class AndroidUpdateOperation {
  /// Creates an operation record.
  const AndroidUpdateOperation({
    required this.id,
    required this.fromVersion,
    required this.fromVersionCode,
    required this.toVersion,
    required this.toVersionCode,
    required this.phase,
    required this.processToken,
    required this.createdAt,
    required this.updatedAt,
    this.detailCode,
  });

  /// Reads a stored record, or null for anything this build cannot trust.
  static AndroidUpdateOperation? fromJson(Object? value) {
    if (value is! Map<String, dynamic> || value['schemaVersion'] != 1) {
      return null;
    }
    final created = DateTime.tryParse(value['createdAt'] as String? ?? '');
    final updated = DateTime.tryParse(value['updatedAt'] as String? ?? '');
    final id = value['id'];
    final from = value['fromVersion'];
    final fromCode = value['fromVersionCode'];
    final to = value['toVersion'];
    final toCode = value['toVersionCode'];
    final phase = value['phase'];
    final token = value['processToken'];
    if (id is! String ||
        from is! String ||
        fromCode is! int ||
        to is! String ||
        toCode is! int ||
        phase is! String ||
        token is! String ||
        created == null ||
        updated == null) {
      return null;
    }
    return AndroidUpdateOperation(
      id: id,
      fromVersion: from,
      fromVersionCode: fromCode,
      toVersion: to,
      toVersionCode: toCode,
      phase: phase,
      detailCode: value['detailCode'] as String?,
      processToken: token,
      createdAt: created,
      updatedAt: updated,
    );
  }

  /// Operation identity.
  final String id;

  /// Version and versionCode installed when the user started.
  final String fromVersion;

  /// See [fromVersion].
  final int fromVersionCode;

  /// The signed target.
  final String toVersion;

  /// See [toVersion].
  final int toVersionCode;

  /// `downloading`, `ready-to-install`, `opening-installer`,
  /// `permission-required`, `installer-launched`, or a result: `installed`,
  /// `not-installed`, `interrupted`, `failed`.
  final String phase;

  /// Typed reason for the phase.
  final String? detailCode;

  /// The process that last wrote an unfinished phase.
  final String processToken;

  /// When the user started.
  final DateTime createdAt;

  /// Last change.
  final DateTime updatedAt;

  /// Whether the phase can still change on its own.
  bool get active => _activePhases.contains(phase);

  /// The stored form.
  Map<String, Object?> toJson() => {
    'schemaVersion': 1,
    'id': id,
    'fromVersion': fromVersion,
    'fromVersionCode': fromVersionCode,
    'toVersion': toVersion,
    'toVersionCode': toVersionCode,
    'phase': phase,
    'detailCode': detailCode,
    'processToken': processToken,
    'createdAt': createdAt.toUtc().toIso8601String(),
    'updatedAt': updatedAt.toUtc().toIso8601String(),
  };

  /// The same operation in [phase].
  AndroidUpdateOperation moved(
    String phase, {
    required DateTime at,
    String? detailCode,
    String? processToken,
  }) => AndroidUpdateOperation(
    id: id,
    fromVersion: fromVersion,
    fromVersionCode: fromVersionCode,
    toVersion: toVersion,
    toVersionCode: toVersionCode,
    phase: phase,
    detailCode: detailCode,
    processToken: processToken ?? this.processToken,
    createdAt: createdAt,
    updatedAt: at,
  );
}

/// This process's identity for unfinished phases. A provider rather than a
/// global, so a rebuilt container reads like a new process.
final androidUpdateProcessTokenProvider = Provider<String>((_) {
  final random = Random.secure();
  return List<int>.generate(
    16,
    (_) => random.nextInt(256),
  ).map((byte) => byte.toRadixString(16).padLeft(2, '0')).join();
});

/// The Android update operation, reconciled on build, on every return to the
/// front, and when the Updates screen opens.
final androidUpdateOperationProvider =
    AsyncNotifierProvider<
      AndroidUpdateOperationController,
      AndroidUpdateOperation?
    >(AndroidUpdateOperationController.new);

/// Starts Android updates and settles what became of them.
final class AndroidUpdateOperationController
    extends AsyncNotifier<AndroidUpdateOperation?> {
  Future<void> _tail = Future<void>.value();

  DateTime _now() => ref.read(appClockProvider)();
  String get _token => ref.read(androidUpdateProcessTokenProvider);

  @override
  Future<AndroidUpdateOperation?> build() async {
    if (!ref.read(androidUpdatePlatformProvider).supported) return null;
    final returns = ref
        .read(sessionNotificationLifecycleMonitorProvider)
        .stateChanges
        .where((value) => value == BrokerAppLifecycleState.resumed)
        .listen((_) => unawaited(reconcile(resumed: true)));
    ref
      ..onDispose(returns.cancel)
      ..listen(androidClientUpdateControllerProvider, (_, next) {
        final value = next.valueOrNull;
        if (value != null) unawaited(_serial(() => _follow(value)));
      });
    final stored = await _read();
    return stored == null ? null : _settled(stored, resumed: false);
  }

  /// Starts (or, after a permission grant, continues) the offered update.
  /// The record is durable before the download begins, so a process that
  /// dies mid-download leaves evidence for the next launch.
  Future<void> start() async {
    final offer = ref.read(androidClientUpdateControllerProvider).valueOrNull;
    final candidate = offer?.candidate;
    if (candidate == null) return;
    await future;
    await _serial(() async {
      final current = state.valueOrNull;
      if (current != null &&
          current.active &&
          current.toVersionCode == candidate.versionCode &&
          current.processToken == _token) {
        return;
      }
      var installedCode = 0;
      try {
        installedCode =
            (await ref.read(androidUpdatePlatformProvider).installedIdentity())
                .versionCode;
      } on Object {
        // The controller refuses an unreadable identity before any offer.
      }
      final now = _now();
      final operation = AndroidUpdateOperation(
        id: '${now.microsecondsSinceEpoch}-$_token',
        fromVersion: ref.read(androidClientVersionProvider),
        fromVersionCode: installedCode,
        toVersion: candidate.version,
        toVersionCode: candidate.versionCode,
        phase: 'downloading',
        processToken: _token,
        createdAt: now,
        updatedAt: now,
      );
      await _write(operation);
      state = AsyncData(operation);
    });
    await ref
        .read(androidClientUpdateControllerProvider.notifier)
        .downloadAndInstall();
  }

  /// Settles the stored operation against the installed build.
  Future<void> reconcile({bool resumed = false}) => _serial(() async {
    final current = state.valueOrNull;
    if (current == null) return;
    final next = await _settled(current, resumed: resumed);
    if (!identical(next, current)) state = AsyncData(next);
  });

  Future<AndroidUpdateOperation> _settled(
    AndroidUpdateOperation operation, {
    required bool resumed,
  }) async {
    if (operation.phase == 'installed') return operation;
    int? installed;
    try {
      installed =
          (await ref.read(androidUpdatePlatformProvider).installedIdentity())
              .versionCode;
    } on Object {
      installed = null;
    }
    String? phase;
    String? code;
    if (installed != null && installed >= operation.toVersionCode) {
      // Even a result recorded earlier yields to the installed build: the
      // installer can finish after the app came back to the front.
      phase = 'installed';
      code = 'installed-version-observed';
    } else if (!operation.active) {
      return operation;
    } else if (operation.phase == 'installer-launched' &&
        (resumed || operation.processToken != _token)) {
      phase = 'not-installed';
      code = 'installer-closed';
    } else if (operation.processToken != _token) {
      phase = 'interrupted';
      code = 'app-process-ended';
    }
    if (phase == null) return operation;
    final next = operation.moved(phase, at: _now(), detailCode: code);
    await _write(next);
    return next;
  }

  Future<void> _follow(AndroidClientUpdateState update) async {
    final current = state.valueOrNull;
    final candidate = update.candidate;
    if (current == null ||
        !current.active ||
        candidate == null ||
        candidate.versionCode != current.toVersionCode) {
      return;
    }
    final phase = switch (update.status) {
      AndroidClientUpdateStatus.downloading => 'downloading',
      AndroidClientUpdateStatus.readyToInstall => 'ready-to-install',
      AndroidClientUpdateStatus.openingInstaller => 'opening-installer',
      AndroidClientUpdateStatus.permissionRequired => 'permission-required',
      AndroidClientUpdateStatus.installerLaunched => 'installer-launched',
      AndroidClientUpdateStatus.failed => 'failed',
      _ => null,
    };
    if (phase == null || phase == current.phase) return;
    final next = current.moved(
      phase,
      at: _now(),
      detailCode: update.detailCode,
      processToken: _token,
    );
    await _write(next);
    state = AsyncData(next);
  }

  Future<AndroidUpdateOperation?> _read() async {
    final database = ref.read(appDatabaseProvider);
    final row =
        await (database.select(database.appSettingRows)..where(
              (table) => table.key.equals(androidUpdateOperationSettingKey),
            ))
            .getSingleOrNull();
    if (row == null) return null;
    try {
      return AndroidUpdateOperation.fromJson(jsonDecode(row.value));
    } on FormatException {
      return null;
    }
  }

  Future<void> _write(AndroidUpdateOperation operation) async {
    final database = ref.read(appDatabaseProvider);
    await database
        .into(database.appSettingRows)
        .insertOnConflictUpdate(
          AppSettingRowsCompanion.insert(
            key: androidUpdateOperationSettingKey,
            value: jsonEncode(operation.toJson()),
            updatedAt: _now(),
          ),
        );
  }

  /// Writes and reconciliations apply one at a time, in order.
  Future<void> _serial(Future<void> Function() action) {
    final run = _tail.then((_) => action());
    _tail = run.then<void>((_) {}, onError: (Object _) {});
    return run;
  }
}
