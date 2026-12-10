import 'dart:async';
import 'dart:convert';
import 'dart:ffi' show Abi;
import 'dart:io';

import 'package:broker_contract/broker_contract.dart';
import 'package:broker_crypto/broker_crypto.dart';
import 'package:cosyncing_client/src/platform/update/local_desktop_updater_contract.dart';
import 'package:cosyncing_client/src/platform/update/standalone_client_update.dart';
import 'package:dio/dio.dart';
import 'package:flutter/services.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

const _window = MethodChannel('com.cosyncing.client/window');

/// Routes each request by installation evidence: the installer's copy goes to
/// the installed helper, an enrolled download replaces itself, and nothing
/// else is offered an in-app update.
LocalDesktopUpdater createLocalDesktopUpdater({
  required Future<Map<String, Object?>> Function() fetchManifest,
  required Dio dio,
}) {
  Future<String?> macosRelaunchJob() async {
    if (!Platform.isMacOS) return null;
    final value = await _window.invokeMethod<String>('updateOperation');
    return value != null && p.isAbsolute(value) ? value : null;
  }

  return RoutingDesktopUpdater(
    bundled: _NativeDesktopUpdater(),
    standalone: StandaloneClientUpdater(
      stateRoot: () async => p.join(
        (await getApplicationSupportDirectory()).path,
        'updates',
        'standalone',
      ),
      fetchManifest: fetchManifest,
      download: (source, target, maxBytes) =>
          _downloadBounded(dio, source, target, maxBytes),
      helperScript: (name) => rootBundle.loadString('assets/updater/$name'),
      host: standaloneHostFor(Abi.current()),
      executable: Platform.resolvedExecutable,
      pid: pid,
      version: cosyncingClientVersion,
      environment: Platform.environment,
      launchJobArgument: macosRelaunchJob,
    ),
  );
}

Future<void> _downloadBounded(
  Dio dio,
  Uri source,
  File target,
  int maxBytes,
) async {
  final response = await dio.getUri<ResponseBody>(
    source,
    options: Options(
      responseType: ResponseType.stream,
      receiveTimeout: const Duration(minutes: 2),
    ),
  );
  final sink = target.openWrite();
  var received = 0;
  try {
    await for (final chunk in response.data!.stream) {
      received += chunk.length;
      if (received > maxBytes) {
        throw const DesktopUpdaterUnavailable(
          'desktop-client-archive-too-large',
        );
      }
      sink.add(chunk);
    }
  } finally {
    await sink.close();
  }
}

/// One updater per request, chosen from evidence rather than from where the
/// app happens to run. Bundled evidence always wins, so the installer's copy
/// never gets a second writer.
final class RoutingDesktopUpdater implements LocalDesktopUpdater {
  /// Routes between the installed helper and the standalone engine.
  RoutingDesktopUpdater({required this.bundled, required this.standalone});

  /// The installer's helper, reached through its receipt or launchd bridge.
  final LocalDesktopUpdater bundled;

  /// The downloaded copy's own engine; also the ownership authority.
  final StandaloneClientUpdater standalone;

  Future<ClientInstallation> _installation() async {
    try {
      return await standalone.installation();
    } on Object {
      // Unreadable standalone state never takes the bundled path away.
      return const ClientInstallation.unknown('desktop-update-setup-required');
    }
  }

  @override
  Future<Map<String, dynamic>> inspect() async {
    final found = await _installation();
    if (found.kind == ClientInstallationKind.standalone) {
      return standalone.inspect();
    }
    try {
      return {...await bundled.inspect(), 'channel': 'bundled'};
    } on DesktopUpdaterUnavailable {
      final reason = found.reason;
      if (found.kind == ClientInstallationKind.unknown &&
          reason != null &&
          reason.startsWith('standalone-')) {
        throw DesktopUpdaterUnavailable(reason);
      }
      rethrow;
    }
  }

  @override
  Future<Map<String, dynamic>> enrollStandalone() =>
      standalone.enrollStandalone();

  /// A job belongs to whichever engine wrote it; a new id belongs to the
  /// engine that owns this copy, so its first status reads "not found".
  Future<LocalDesktopUpdater> _for(String id) async =>
      await standalone.owns(id) ||
          (await _installation()).kind == ClientInstallationKind.standalone
      ? standalone
      : bundled;

  @override
  Future<Map<String, dynamic>> prepare(String id, String releaseId) async =>
      (await _for(id)).prepare(id, releaseId);

  @override
  Future<Map<String, dynamic>> arm(String id) async => (await _for(id)).arm(id);

  @override
  Future<Map<String, dynamic>> status(String id) async =>
      (await _for(id)).status(id);

  @override
  Future<void> cancel(String id) async => (await _for(id)).cancel(id);

  @override
  Future<void> acknowledgeStartup(String version) async {
    // Each engine acknowledges only a relaunch it started; one failing never
    // costs the other its report.
    try {
      await standalone.acknowledgeStartup(version);
    } on Object {
      // The standalone helper records an unconfirmed start on its own.
    }
    await bundled.acknowledgeStartup(version);
  }
}

class _NativeDesktopUpdater implements LocalDesktopUpdater {
  String get _home =>
      Platform.environment['COSYNCING_DESKTOP_UPDATE_HOME'] ??
      Platform.environment['COSYNCING_HOME'] ??
      p.join(
        Platform.environment[Platform.isWindows ? 'USERPROFILE' : 'HOME'] ?? '',
        '.cosyncing',
      );

  Future<Map<String, String>> _receipt() async {
    if (!Platform.isLinux && !Platform.isMacOS && !Platform.isWindows) {
      throw const DesktopUpdaterUnavailable('desktop-update-unsupported');
    }
    final receipt = File(p.join(_home, 'bootstrap-receipt'));
    if (!receipt.existsSync() || receipt.lengthSync() > 16384) {
      throw const DesktopUpdaterUnavailable('desktop-update-setup-required');
    }
    final values = <String, String>{};
    for (final line in (await receipt.readAsString()).split(RegExp(r'\r?\n'))) {
      if (line.isEmpty) continue;
      final separator = line.indexOf('=');
      if (separator < 1 || values.containsKey(line.substring(0, separator))) {
        throw const DesktopUpdaterUnavailable('desktop-update-receipt-invalid');
      }
      values[line.substring(0, separator)] = line.substring(separator + 1);
    }
    final application = values['application'] ?? '';
    final runtime = values['runtime'] ?? '';
    if (values['schemaVersion'] != '2' ||
        values['product'] != 'cosyncing' ||
        values['distribution'] != 'bootstrap-js' ||
        !p.isAbsolute(runtime) ||
        !p.equals(application, p.join(_home, 'bin', 'cosyncing')) ||
        !File(runtime).existsSync()) {
      throw const DesktopUpdaterUnavailable('desktop-update-setup-required');
    }
    final file = File(application);
    if (FileSystemEntity.typeSync(application, followLinks: false) !=
        FileSystemEntityType.file) {
      throw const DesktopUpdaterUnavailable('desktop-update-runner-untrusted');
    }
    final digest = await sha256StreamDigest(file.openRead());
    if (digest.digest != 'sha256:${values['sha256']}') {
      throw const DesktopUpdaterUnavailable('desktop-update-runner-untrusted');
    }
    return values;
  }

  Future<Map<String, dynamic>> _run(List<String> arguments) async {
    if (Platform.isMacOS) return _bridge(arguments);
    final receipt = await _receipt();
    final process = await Process.start(
      receipt['runtime']!,
      [receipt['application']!, 'client-update', ...arguments],
      environment: {'COSYNCING_HOME': _home},
    );
    final output = <int>[];
    final errors = process.stderr.drain<void>();
    final stdout = () async {
      await for (final chunk in process.stdout) {
        if (output.length + chunk.length > 256 * 1024) {
          process.kill();
          throw const DesktopUpdaterUnavailable(
            'desktop-update-output-invalid',
          );
        }
        output.addAll(chunk);
      }
    }();
    try {
      final completed = await Future.wait<Object?>([
        process.exitCode,
        stdout,
        errors,
      ], eagerError: true).timeout(const Duration(minutes: 11));
      final code = completed.first;
      final json = jsonDecode(utf8.decode(output)) as Map<String, dynamic>;
      if (code != 0 || json['ok'] != true) {
        throw DesktopUpdaterUnavailable(
          json['detailCode'] as String? ?? 'desktop-update-failed',
        );
      }
      return json;
    } on TimeoutException {
      process.kill();
      throw const DesktopUpdaterUnavailable('desktop-update-helper-timeout');
    }
  }

  Future<Map<String, dynamic>> _bridge(List<String> arguments) async {
    final container = Platform.environment['HOME'] ?? '';
    final endpoint = File(
      p.join(container, '.cosyncing', 'desktop-updater.json'),
    );
    if (!endpoint.existsSync() || endpoint.lengthSync() > 16384) {
      throw const DesktopUpdaterUnavailable('desktop-update-setup-required');
    }
    final address =
        jsonDecode(await endpoint.readAsString()) as Map<String, dynamic>;
    final port = address['port'];
    final token = address['token'];
    if (address['schemaVersion'] != 1 ||
        port is! int ||
        port < 1 ||
        port > 65535 ||
        token is! String ||
        !RegExp(r'^[A-Za-z0-9_-]{43}$').hasMatch(token)) {
      throw const DesktopUpdaterUnavailable('desktop-update-endpoint-invalid');
    }
    final body = <String, dynamic>{'action': arguments.first};
    var index = 1;
    if (index < arguments.length && !arguments[index].startsWith('--')) {
      body['id'] = arguments[index++];
    }
    const names = {
      '--pid': 'pid',
      '--executable': 'executable',
      '--release': 'releaseId',
      '--version': 'version',
    };
    while (index < arguments.length) {
      final key = names[arguments[index++]]!;
      final value = arguments[index++];
      body[key] = key == 'pid' ? int.parse(value) : value;
    }
    final client = HttpClient()
      ..connectionTimeout = const Duration(seconds: 10);
    try {
      final request = await client.postUrl(
        Uri.http('127.0.0.1:$port', '/update'),
      );
      request.headers
        ..contentType = ContentType.json
        ..set('x-cosyncing-desktop-update', token);
      request.write(jsonEncode(body));
      final response = await request.close().timeout(
        const Duration(minutes: 11),
      );
      final output = <int>[];
      await for (final chunk in response.timeout(const Duration(seconds: 20))) {
        if (output.length + chunk.length > 256 * 1024) {
          throw const DesktopUpdaterUnavailable(
            'desktop-update-output-invalid',
          );
        }
        output.addAll(chunk);
      }
      final result = jsonDecode(utf8.decode(output)) as Map<String, dynamic>;
      if (response.statusCode != 200 ||
          result['ok'] != true ||
          result['installationId'] != null &&
              result['installationId'] != address['installationId']) {
        throw DesktopUpdaterUnavailable(
          result['detailCode'] as String? ??
              'desktop-update-helper-unavailable',
        );
      }
      return result;
    } finally {
      client.close(force: true);
    }
  }

  @override
  Future<Map<String, dynamic>> enrollStandalone() async =>
      throw const DesktopUpdaterUnavailable('desktop-update-setup-required');
  @override
  Future<Map<String, dynamic>> inspect() => _run([
    'inspect',
    '--pid',
    '$pid',
    '--executable',
    Platform.resolvedExecutable,
    '--version',
    cosyncingClientVersion,
  ]);
  @override
  Future<Map<String, dynamic>> prepare(String id, String release) => _run([
    'prepare',
    id,
    '--pid',
    '$pid',
    '--executable',
    Platform.resolvedExecutable,
    '--release',
    release,
  ]);
  @override
  Future<Map<String, dynamic>> arm(String id) => _run(['apply', id]);
  @override
  Future<Map<String, dynamic>> status(String id) => _run(['status', id]);
  @override
  Future<void> cancel(String id) async {
    await _run(['cancel', id]);
  }

  @override
  Future<void> acknowledgeStartup(String version) async {
    final id = Platform.isMacOS
        ? await _window.invokeMethod<String>('updateOperation')
        : Platform.environment['COSYNCING_DESKTOP_UPDATE_ID'];
    // A job directory is a standalone relaunch, acknowledged by that engine.
    if (id == null || p.isAbsolute(id)) return;
    await _run(['ack', id, '--pid', '$pid', '--version', version]);
  }
}
