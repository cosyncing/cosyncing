// The standalone desktop updater against real files and real processes: the
// shipped POSIX helper script, a real signed-row archive, and a running "app"
// whose exit the helper must observe before it touches the install root.
//
// The app binary is a copy of `sleep` with a version tag appended (ELF
// loaders ignore trailing bytes), so the old and new builds run and differ.
@TestOn('linux')
library;

import 'dart:convert';
import 'dart:io';

import 'package:broker_crypto/broker_crypto.dart';
import 'package:cosyncing_client/src/platform/update/local_desktop_updater_contract.dart';
import 'package:cosyncing_client/src/platform/update/local_desktop_updater_native.dart';
import 'package:cosyncing_client/src/platform/update/standalone_client_update.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;

const _job = '11111111-1111-4111-8111-111111111111';
const _release = 'rel-2.0.0+2222222';
const _asset = 'cosyncing-client-2.0.0-linux-x64.tar.gz';
final Uri _mirrorArchive = Uri.parse(
  'https://dl.cosyncing.com/broker-v2.0.0/$_asset',
);
final Uri _githubArchive = Uri.parse(
  'https://github.com/cosyncing/cosyncing/releases/download/'
  'broker-v2.0.0/$_asset',
);

/// The installer's helper on a host where it cannot answer.
final class _SilentHelper implements LocalDesktopUpdater {
  @override
  Future<Map<String, dynamic>> inspect() async =>
      throw const DesktopUpdaterUnavailable('desktop-update-helper-timeout');

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

final class _Sandbox {
  _Sandbox() : base = Directory.systemTemp.createTempSync('cosy-standalone-') {
    for (final name in ['apps', 'state', 'home', 'build', 'bin']) {
      Directory(p.join(base.path, name)).createSync();
    }
    root = p.join(base.path, 'apps', 'Cosyncing');
    _tree(root, '1.0.0');
    _tree(p.join(base.path, 'build', 'Cosyncing'), '2.0.0');
    final result = Process.runSync('tar', [
      '-czf',
      archive.path,
      '-C',
      p.join(base.path, 'build'),
      'Cosyncing',
    ]);
    expect(result.exitCode, 0, reason: '${result.stderr}');
  }

  final Directory base;
  late final String root;
  final _processes = <Process>[];
  final downloads = <Uri>[];

  /// Hosts that serve something other than the signed archive.
  final wrongCopies = <String>{};

  File get archive => File(p.join(base.path, 'bin', _asset));
  String get executable => p.join(root, 'cosyncing');
  String get state => p.join(base.path, 'state');
  String get jobDir => p.join(state, 'jobs', _job);
  String get home => p.join(base.path, 'home');

  static String get _sleep =>
      File('/usr/bin/sleep').existsSync() ? '/usr/bin/sleep' : '/bin/sleep';

  static void _tree(String root, String version) {
    final assets = Directory(p.join(root, 'data', 'flutter_assets'))
      ..createSync(recursive: true);
    File(p.join(assets.path, 'version.json')).writeAsStringSync(
      jsonEncode({
        'app_name': 'cosyncing_client',
        'package_name': 'cosyncing_client',
        'version': version,
      }),
    );
    final exe = File(p.join(root, 'cosyncing'))
      ..writeAsBytesSync([
        ...File(_sleep).readAsBytesSync(),
        ...utf8.encode('\ncosyncing $version\n'),
      ]);
    expect(Process.runSync('chmod', ['755', exe.path]).exitCode, 0);
  }

  Future<Map<String, Object?>> manifest({
    bool safeDowngrade = false,
    String? sha256,
  }) async => {
    'schemaVersion': 1,
    'version': '2.0.0',
    'updater': {
      'schemaVersion': 1,
      'releaseId': _release,
      'safeDowngrade': safeDowngrade,
    },
    'standaloneUpdater': {
      'schemaVersion': 1,
      'minimumHelperVersion': '1.0.0',
      'hosts': {
        'linux-x64': {
          'capabilities': ['replace', 'relaunch', 'rollback'],
        },
      },
    },
    'desktopClients': {
      'linux-x64': {
        'name': _asset,
        'version': '2.0.0',
        'size': archive.lengthSync(),
        'sha256':
            sha256 ??
            (await sha256StreamDigest(
              archive.openRead(),
            )).digest.substring(7),
        'url':
            'https://github.com/cosyncing/cosyncing/releases/download/'
            'broker-v2.0.0/$_asset',
      },
    },
  };

  StandaloneClientUpdater updater({
    required int pid,
    String version = '1.0.0',
    Map<String, String> environment = const {},
    Duration startWait = const Duration(seconds: 20),
    bool safeDowngrade = false,
    String? sha256,
  }) => StandaloneClientUpdater(
    stateRoot: () async => state,
    fetchManifest: () => manifest(safeDowngrade: safeDowngrade, sha256: sha256),
    download: (source, target, maxBytes) async {
      downloads.add(source);
      if (wrongCopies.contains(source.host)) {
        await target.writeAsString('not the signed archive');
        return;
      }
      await archive.copy(target.path);
    },
    helperScript: (name) => File('assets/updater/$name').readAsString(),
    host: 'linux-x64',
    executable: executable,
    pid: pid,
    version: version,
    environment: {'HOME': home, ...environment},
    exitWait: const Duration(seconds: 15),
    startWait: startWait,
  );

  /// A running build of whatever is installed at the root now.
  Future<Process> launch() async {
    final process = await Process.start(executable, ['120']);
    _processes.add(process);
    return process;
  }

  /// The helper's own record, once [done] accepts its phase.
  Future<Map<String, String>> helper(bool Function(String phase) done) async {
    final deadline = DateTime.now().add(const Duration(seconds: 45));
    final file = File(p.join(jobDir, 'helper.state'));
    while (DateTime.now().isBefore(deadline)) {
      if (file.existsSync()) {
        final values = <String, String>{
          for (final line in file.readAsLinesSync())
            if (line.contains('='))
              line.substring(0, line.indexOf('=')): line.substring(
                line.indexOf('=') + 1,
              ),
        };
        final phase = values['phase'];
        if (phase != null && done(phase)) return values;
      }
      // Observes a separate process; there is no event to await.
      await Future<void>.delayed(const Duration(milliseconds: 50));
    }
    fail('the helper never reached the expected phase');
  }

  String retired() =>
      p.join(base.path, 'apps', '.cosyncing-client.retired-$_job');

  void dispose() {
    for (final process in _processes) {
      process.kill(ProcessSignal.sigkill);
    }
    base.deleteSync(recursive: true);
  }
}

const _terminal = {'succeeded', 'failed', 'rolled_back', 'needs_attention'};

/// The trailing version tag of the build installed at the root.
String _tag(String executable) {
  final bytes = File(executable).readAsBytesSync();
  final text = latin1.decode(bytes.sublist(bytes.length - 24));
  return RegExp(r'cosyncing (\d+\.\d+\.\d+)').firstMatch(text)!.group(1)!;
}

void main() {
  late _Sandbox sandbox;
  setUp(() => sandbox = _Sandbox());
  tearDown(() => sandbox.dispose());

  test(
    'ownership: the installer copy is bundled, packaged and unenrolled '
    'copies are never updated in place, and a changed binary is stale',
    () async {
      // No build runs here: Linux refuses writes to a running executable.
      var updater = sandbox.updater(pid: pid);
      var found = await updater.installation();
      expect(found.kind, ClientInstallationKind.unknown);
      expect(found.reason, 'standalone-enrollment-available');
      await expectLater(
        updater.inspect(),
        throwsA(
          isA<DesktopUpdaterUnavailable>().having(
            (e) => e.detailCode,
            'detailCode',
            'standalone-enrollment-available',
          ),
        ),
      );

      // The installer's receipt names this exact binary: never a second writer.
      final digest = (await sha256StreamDigest(
        File(sandbox.executable).openRead(),
      )).digest.substring(7);
      final receipt = File(p.join(sandbox.home, '.cosyncing', 'client-receipt'))
        ..createSync(recursive: true)
        ..writeAsStringSync(
          'schemaVersion=1\nproduct=cosyncing\nhost=linux-x64\n'
          'path=${sandbox.root}\nversion=1.0.0\nsha256=${'0' * 64}\n'
          'executableSha256=$digest\n',
        );
      expect(
        (await updater.installation()).kind,
        ClientInstallationKind.bundled,
      );
      await expectLater(
        updater.enrollStandalone(),
        throwsA(isA<DesktopUpdaterUnavailable>()),
      );
      // A helper that cannot answer leaves it the installer's copy.
      await expectLater(
        RoutingDesktopUpdater(
          bundled: _SilentHelper(),
          standalone: updater,
        ).inspect(),
        throwsA(
          isA<DesktopUpdaterUnavailable>()
              .having((e) => e.bundled, 'bundled', isTrue)
              .having(
                (e) => e.detailCode,
                'detailCode',
                'desktop-update-helper-timeout',
              ),
        ),
      );
      receipt.deleteSync();

      // A package manager's copy is refused before any consent is offered.
      updater = sandbox.updater(
        pid: pid,
        environment: {'APPIMAGE': '/tmp/Cosyncing.AppImage'},
      );
      found = await updater.installation();
      expect(found.reason, 'standalone-packaged');
      await expectLater(
        updater.enrollStandalone(),
        throwsA(
          isA<DesktopUpdaterUnavailable>().having(
            (e) => e.detailCode,
            'detailCode',
            'standalone-packaged',
          ),
        ),
      );

      // Consent binds this root and these bytes; other bytes make it stale.
      updater = sandbox.updater(pid: pid);
      final identity = await updater.enrollStandalone();
      expect(identity['channel'], 'standalone');
      expect(identity['host'], 'linux-x64');
      expect(
        (await updater.installation()).kind,
        ClientInstallationKind.standalone,
      );
      File(
        sandbox.executable,
      ).writeAsStringSync('tampered', mode: FileMode.append);
      found = await updater.installation();
      expect(found.reason, 'standalone-receipt-stale');
      expect(sandbox.downloads, isEmpty, reason: 'ownership never downloads');
    },
  );

  test('a mirror copy that is not the signed archive falls back to GitHub, '
      'and only the signed bytes are staged', () async {
    final app = await sandbox.launch();
    final updater = sandbox.updater(pid: app.pid);
    await updater.enrollStandalone();
    sandbox.wrongCopies.add('dl.cosyncing.com');
    final job = await updater.prepare(_job, _release);
    expect(job['phase'], 'ready');
    expect(sandbox.downloads, [_mirrorArchive, _githubArchive]);
  });

  test('an enrolled copy is replaced only after it exits, reopens, and keeps '
      'the update once the new build reports its own start', () async {
    final app = await sandbox.launch();
    final updater = sandbox.updater(pid: app.pid);
    await updater.enrollStandalone();

    var job = await updater.prepare(_job, _release);
    expect(job['phase'], 'ready');
    expect(sandbox.downloads, [_mirrorArchive], reason: 'the mirror is first');
    expect(_tag(sandbox.executable), '1.0.0', reason: 'staging is beside it');

    job = await updater.arm(_job);
    expect(job['phase'], 'waiting-for-exit');
    expect(_tag(sandbox.executable), '1.0.0', reason: 'nothing before exit');

    app.kill();
    await app.exitCode;
    await sandbox.helper((phase) => phase == 'verifying');
    expect(_tag(sandbox.executable), '2.0.0');

    // The reopened build reports its start into its own job.
    final reopened = await sandbox.launch();
    final next = sandbox.updater(
      pid: reopened.pid,
      version: '2.0.0',
      environment: {'COSYNCING_STANDALONE_UPDATE_JOB': sandbox.jobDir},
    );
    await next.acknowledgeStartup('2.0.0');
    final result = await sandbox.helper(_terminal.contains);
    expect(result['phase'], 'succeeded');
    expect((await next.status(_job))['phase'], 'succeeded');
    expect(Directory(sandbox.retired()).existsSync(), isFalse);
    // The receipt follows the bytes the helper installed.
    expect(
      (await next.installation()).kind,
      ClientInstallationKind.standalone,
    );
    expect((await next.inspect())['version'], '2.0.0');
  });

  test('a start that never reports keeps both trees, and only a release that '
      'allows the old build back restores it', () async {
    for (final safe in [false, true]) {
      final app = await sandbox.launch();
      final updater = sandbox.updater(
        pid: app.pid,
        startWait: const Duration(seconds: 1),
        safeDowngrade: safe,
      );
      await updater.enrollStandalone();
      await updater.prepare(_job, _release);
      await updater.arm(_job);
      app.kill();
      await app.exitCode;
      final result = await sandbox.helper(_terminal.contains);
      expect(result['detail'], 'startup-unconfirmed');
      if (safe) {
        expect(result['phase'], 'rolled_back');
        expect(_tag(sandbox.executable), '1.0.0');
        expect(Directory(sandbox.retired()).existsSync(), isFalse);
      } else {
        expect(result['phase'], 'needs_attention');
        expect(_tag(sandbox.executable), '2.0.0');
        expect(
          _tag(p.join(sandbox.retired(), 'cosyncing')),
          '1.0.0',
          reason: 'the previous build is kept for recovery',
        );
        // Reset for the second pass.
        sandbox.dispose();
        sandbox = _Sandbox();
      }
    }
  });

  test('a refused digest never touches the install root', () async {
    final app = await sandbox.launch();
    final updater = sandbox.updater(pid: app.pid, sha256: 'f' * 64);
    await updater.enrollStandalone();
    await expectLater(
      updater.prepare(_job, _release),
      throwsA(
        isA<DesktopUpdaterUnavailable>().having(
          (e) => e.detailCode,
          'detailCode',
          'desktop-client-digest-mismatch',
        ),
      ),
    );
    expect((await updater.status(_job))['phase'], 'failed');
    expect(_tag(sandbox.executable), '1.0.0');
    expect(
      Directory(p.join(sandbox.base.path, 'apps')).listSync().map(
        (entry) => p.basename(entry.path),
      ),
      ['Cosyncing'],
    );
    await expectLater(
      updater.arm(_job),
      completion(containsPair('phase', 'failed')),
    );
    expect(File(p.join(sandbox.jobDir, 'helper.state')).existsSync(), isFalse);
  });
}
