// Native-only standalone desktop updater. Its job phases are the bundled
// helper's vocabulary, so one coordinator drives both.
// ignore_for_file: public_member_api_docs

import 'dart:convert';
import 'dart:ffi' show Abi;
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:broker_crypto/broker_crypto.dart';
import 'package:cosyncing_client/src/platform/update/local_desktop_updater_contract.dart';
import 'package:cosyncing_client/src/platform/update/stable_release_manifest.dart';
import 'package:path/path.dart' as p;

/// Format of the helper scripts in `assets/updater/`. A signed release names
/// the oldest format that may install it (`standaloneUpdater`).
const standaloneHelperVersion = '1.0.0';
const _requiredCapabilities = ['replace', 'relaunch', 'rollback'];
const int _maxArchiveBytes = 256 * 1024 * 1024;
const _terminal = {
  'succeeded',
  'failed',
  'rolled_back',
  'needs_attention',
  'cancelled',
};
final _jobId = RegExp(
  r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
);
final _sha256Hex = RegExp(r'^[a-f0-9]{64}$');
const _macBundleId = 'com.cosyncing.client';

/// Downloads one asset to [target], refusing more than [maxBytes]; the caller
/// verifies size and digest against the signed manifest.
typedef StandaloneAssetDownload =
    Future<void> Function(Uri source, File target, int maxBytes);

/// Where this desktop copy's update authority comes from.
enum ClientInstallationKind { bundled, standalone, unknown }

/// Ownership evidence for the running executable. `reason` is a typed detail
/// code for [ClientInstallationKind.unknown].
final class ClientInstallation {
  const ClientInstallation(this.kind, {this.reason, this.root});
  const ClientInstallation.unknown(String this.reason, {this.root})
    : kind = ClientInstallationKind.unknown;

  final ClientInstallationKind kind;
  final String? reason;
  final String? root;
}

/// The release host key for this process, or null where no desktop archive
/// is published.
String? standaloneHostFor(Abi abi) => switch (abi) {
  Abi.linuxX64 => 'linux-x64',
  Abi.macosArm64 => 'macos-arm64',
  Abi.windowsX64 => 'windows-x64',
  _ => null,
};

String _executableInRoot(String host) => switch (host) {
  'macos-arm64' => p.join('Contents', 'MacOS', 'Cosyncing'),
  'windows-x64' => 'cosyncing.exe',
  _ => 'cosyncing',
};

String _versionFile(String host) => host == 'macos-arm64'
    ? p.join(
        'Contents',
        'Frameworks',
        'App.framework',
        'Versions',
        'A',
        'Resources',
        'flutter_assets',
        'version.json',
      )
    : p.join('data', 'flutter_assets', 'version.json');

String _assetName(String host, String version) => host == 'linux-x64'
    ? 'cosyncing-client-$version-linux-x64.tar.gz'
    : 'cosyncing-client-$version-$host-unsigned.zip';

/// Replaces a downloaded desktop copy with a newer signed release.
///
/// The app downloads, verifies and stages; a pinned helper script started
/// detached proves the app exited, swaps the trees, reopens the app and keeps
/// the update only when the new build reports its own start. Nothing here can
/// be reached remotely: the only caller is this app's Updates screen.
final class StandaloneClientUpdater implements LocalDesktopUpdater {
  StandaloneClientUpdater({
    required this.stateRoot,
    required this.fetchManifest,
    required this.download,
    required this.helperScript,
    required this.host,
    required this.executable,
    required this.pid,
    required this.version,
    required this.environment,
    this.launchJobArgument,
    this.sources = stableReleaseSources,
    this.exitWait = const Duration(seconds: 30),
    this.startWait = const Duration(seconds: 60),
    this.armWait = const Duration(seconds: 10),
    DateTime Function()? now,
  }) : _now = now ?? DateTime.now;

  /// App-owned directory for the enrollment receipt and jobs.
  final Future<String> Function() stateRoot;

  /// The signed, verified stable manifest, from the first release source
  /// that serves one.
  final Future<Map<String, Object?>> Function() fetchManifest;
  final StandaloneAssetDownload download;

  /// The helper script text by asset name.
  final Future<String> Function(String name) helperScript;
  final String? host;
  final String executable;
  final int pid;
  final String version;
  final Map<String, String> environment;

  /// macOS reopens the app with `--cosyncing-update=<job directory>` (the
  /// argument the window channel already reports) instead of a variable.
  final Future<String?> Function()? launchJobArgument;

  /// Where the archive is downloaded from, in order: each source's copy of
  /// this release's asset, then the URL the manifest names.
  final List<StableReleaseSource> sources;
  final Duration exitWait;
  final Duration startWait;
  final Duration armWait;
  final DateTime Function() _now;

  bool get _windows => host == 'windows-x64';
  final _preparing = <String>{};

  // ---------------------------------------------------------------- ownership

  /// Ownership of the running executable. Bundled evidence always wins, so a
  /// path the installer records never gets a second writer.
  Future<ClientInstallation> installation() async {
    final host = this.host;
    if (host == null) {
      return const ClientInstallation.unknown('desktop-update-unsupported');
    }
    final exe = _canonical(executable);
    final root = _rootOf(host, exe);
    if (root == null) {
      return const ClientInstallation.unknown('standalone-layout-unrecognized');
    }
    final bundled = await _bundledEvidence(host, exe, root);
    if (bundled != null) return bundled;
    final receipt = await _readReceipt();
    if (receipt != null &&
        receipt['host'] == host &&
        _same(receipt['root'] as String? ?? '', root) &&
        _same(receipt['executable'] as String? ?? '', exe)) {
      final digest = await _digest(exe);
      if (receipt['executableSha256'] == digest ||
          await _rebindAfterUpdate(receipt, digest)) {
        final blocked = _sandboxOrTranslocation(root);
        if (blocked != null) return ClientInstallation.unknown(blocked);
        return ClientInstallation(
          ClientInstallationKind.standalone,
          root: root,
        );
      }
      return ClientInstallation.unknown('standalone-receipt-stale', root: root);
    }
    // A passive check never writes next to the app; enrollment probes.
    final blocked = await _ineligible(host, root, probe: false);
    return ClientInstallation.unknown(
      blocked ?? 'standalone-enrollment-available',
      root: root,
    );
  }

  String _canonical(String path) {
    try {
      return p.normalize(File(path).resolveSymbolicLinksSync());
    } on FileSystemException {
      return p.normalize(p.absolute(path));
    }
  }

  bool _same(String a, String b) {
    final left = p.normalize(a);
    final right = p.normalize(b);
    return _windows ? left.toLowerCase() == right.toLowerCase() : left == right;
  }

  String? _rootOf(String host, String exe) {
    final relative = _executableInRoot(host);
    final segments = p.split(relative).length;
    var root = exe;
    for (var i = 0; i < segments; i++) {
      root = p.dirname(root);
    }
    if (!_same(p.join(root, relative), exe)) return null;
    if (host == 'macos-arm64' && !root.endsWith('.app')) return null;
    return root;
  }

  String get _bundledHome =>
      environment['COSYNCING_DESKTOP_UPDATE_HOME'] ??
      environment['COSYNCING_HOME'] ??
      p.join(
        environment[_windows ? 'USERPROFILE' : 'HOME'] ?? '',
        '.cosyncing',
      );

  bool get _sandboxed => environment.containsKey('APP_SANDBOX_CONTAINER_ID');

  Future<ClientInstallation?> _bundledEvidence(
    String host,
    String exe,
    String root,
  ) async {
    // A sandboxed build cannot read the installer's receipt or rename its own
    // bundle; the macOS client ships unsandboxed.
    if (_sandboxed) return null;
    final file = File(p.join(_bundledHome, 'client-receipt'));
    if (!file.existsSync() || file.lengthSync() > 16384) return null;
    final values = <String, String>{};
    for (final line in (await file.readAsString()).split(RegExp(r'\r?\n'))) {
      final separator = line.indexOf('=');
      if (separator > 0) {
        values[line.substring(0, separator)] = line.substring(separator + 1);
      }
    }
    final path = values['path'];
    if (values['product'] != 'cosyncing' ||
        values['host'] != host ||
        path == null ||
        !_same(p.join(_canonical(path), _executableInRoot(host)), exe)) {
      return null;
    }
    return values['executableSha256'] == await _digest(exe)
        ? ClientInstallation(ClientInstallationKind.bundled, root: root)
        : ClientInstallation.unknown('bundled-receipt-mismatch', root: root);
  }

  String? _sandboxOrTranslocation(String root) {
    if (host != 'macos-arm64') return null;
    if (_sandboxed) return 'standalone-sandboxed';
    if (root.contains('/AppTranslocation/')) return 'standalone-translocated';
    return null;
  }

  /// Why this copy cannot be enrolled, or null when it can. Only [probe]
  /// proves the parent writable, by creating and removing one file there.
  Future<String?> _ineligible(
    String host,
    String root, {
    required bool probe,
  }) async {
    final sandbox = _sandboxOrTranslocation(root);
    if (sandbox != null) return sandbox;
    if (host == 'linux-x64' &&
        (environment.containsKey('APPIMAGE') ||
            environment.containsKey('FLATPAK_ID') ||
            environment.containsKey('SNAP') ||
            ['/nix/store/', '/snap/', '/app/'].any(root.startsWith))) {
      return 'standalone-packaged';
    }
    if (_windows) {
      for (final key in ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
        final protected = environment[key];
        if (protected != null &&
            protected.isNotEmpty &&
            (p.isWithin(protected.toLowerCase(), root.toLowerCase()) ||
                _same(protected, root))) {
          return 'standalone-location-protected';
        }
      }
    }
    if (!probe) return null;
    // The swap is two renames in the root's parent; prove this user can
    // create there rather than guessing from modes or owners.
    final probeFile = File(
      p.join(p.dirname(root), '.cosyncing-update-probe-${_randomId()}'),
    );
    try {
      await probeFile.create(exclusive: true);
      await probeFile.delete();
    } on FileSystemException {
      return host == 'macos-arm64' && root.startsWith('/Volumes/')
          ? 'standalone-read-only'
          : 'standalone-location-protected';
    }
    return null;
  }

  Future<String> _receiptPath() async =>
      p.join(await stateRoot(), 'standalone-receipt.json');

  Future<Map<String, dynamic>?> _readReceipt() async {
    final file = File(await _receiptPath());
    if (!file.existsSync() || file.lengthSync() > 16384) return null;
    try {
      final value = jsonDecode(await file.readAsString());
      return value is Map<String, dynamic> && value['schemaVersion'] == 1
          ? value
          : null;
    } on FormatException {
      return null;
    }
  }

  /// The helper's proof that these exact bytes were installed in place of the
  /// enrolled ones: a job for this root whose candidate digest is the running
  /// executable, and which either finished or is waiting on this process's own
  /// startup report.
  Future<bool> _rebindAfterUpdate(
    Map<String, dynamic> receipt,
    String digest,
  ) async {
    final jobs = Directory(p.join(await stateRoot(), 'jobs'));
    if (!jobs.existsSync()) return false;
    for (final entry in jobs.listSync(followLinks: false)) {
      if (entry is! Directory || !_jobId.hasMatch(p.basename(entry.path))) {
        continue;
      }
      final job = await _readJob(p.basename(entry.path));
      if (job == null ||
          job['candidateSha256'] != digest ||
          !_same(job['root'] as String? ?? '', receipt['root'] as String)) {
        continue;
      }
      final helper = await _readHelperState(job['id'] as String);
      final ack = File(p.join(entry.path, 'startup.ack'));
      final acknowledged =
          ack.existsSync() &&
          (await ack.readAsString()).trim().split(RegExp(r'\s+')).first ==
              '$pid';
      if (helper?['phase'] == 'succeeded' ||
          (helper?['phase'] == 'verifying' && acknowledged)) {
        await _writeJson(await _receiptPath(), {
          ...receipt,
          'version': job['version'],
          'executableSha256': digest,
          'updatedAt': _now().toUtc().toIso8601String(),
        });
        return true;
      }
    }
    return false;
  }

  @override
  Future<Map<String, dynamic>> inspect() async {
    final current = await installation();
    if (current.kind != ClientInstallationKind.standalone) {
      throw DesktopUpdaterUnavailable(
        current.reason ?? 'desktop-update-setup-required',
      );
    }
    final receipt = (await _readReceipt())!;
    return {
      'channel': 'standalone',
      'helperVersion': standaloneHelperVersion,
      'version': version,
      'host': host,
      'installationId': receipt['installationId'],
    };
  }

  /// Explicit consent for this copy to replace itself. Re-runs every check.
  @override
  Future<Map<String, dynamic>> enrollStandalone() async {
    final current = await installation();
    if (current.kind == ClientInstallationKind.standalone) return inspect();
    if (current.reason != 'standalone-enrollment-available' &&
        current.reason != 'standalone-receipt-stale') {
      throw DesktopUpdaterUnavailable(
        current.reason ?? 'desktop-update-setup-required',
      );
    }
    final blocked = await _ineligible(host!, current.root!, probe: true);
    if (blocked != null) throw DesktopUpdaterUnavailable(blocked);
    final exe = _canonical(executable);
    await _writeJson(await _receiptPath(), {
      'schemaVersion': 1,
      'installationId': _randomId(),
      'host': host,
      'root': current.root,
      'executable': exe,
      'version': version,
      'executableSha256': await _digest(exe),
      'enrolledAt': _now().toUtc().toIso8601String(),
    });
    return inspect();
  }

  // --------------------------------------------------------------------- jobs

  Future<String> _jobDir(String id) async {
    if (!_jobId.hasMatch(id)) {
      throw const DesktopUpdaterUnavailable('desktop-update-id-invalid');
    }
    return p.join(await stateRoot(), 'jobs', id);
  }

  /// Whether [id] names a standalone job, so status/arm/cancel route here.
  Future<bool> owns(String id) async =>
      _jobId.hasMatch(id) &&
      File(p.join(await _jobDir(id), 'job.json')).existsSync();

  Future<Map<String, dynamic>?> _readJob(String id) async {
    final file = File(p.join(await _jobDir(id), 'job.json'));
    if (!file.existsSync() || file.lengthSync() > 64 * 1024) return null;
    final value = jsonDecode(await file.readAsString());
    if (value is! Map<String, dynamic> ||
        value['schemaVersion'] != 1 ||
        value['id'] != id) {
      throw const DesktopUpdaterUnavailable('desktop-update-job-invalid');
    }
    return value;
  }

  Future<Map<String, String>?> _readHelperState(String id) async {
    final file = File(p.join(await _jobDir(id), 'helper.state'));
    if (!file.existsSync()) return null;
    final values = <String, String>{};
    for (final line in (await file.readAsString()).split(RegExp(r'\r?\n'))) {
      final separator = line.indexOf('=');
      if (separator > 0) {
        values[line.substring(0, separator)] = line.substring(separator + 1);
      }
    }
    return values['phase'] == null ? null : values;
  }

  Future<void> _writeJob(Map<String, dynamic> job, String phase, String code) {
    job
      ..['phase'] = phase
      ..['detailCode'] = code
      ..['updatedAt'] = _now().toUtc().toIso8601String();
    return _jobDir(
      job['id']! as String,
    ).then((dir) => _writeJson(p.join(dir, 'job.json'), job));
  }

  Map<String, dynamic> _public(Map<String, dynamic> job) => {
    'schemaVersion': 1,
    'id': job['id'],
    'releaseId': job['releaseId'],
    'version': job['version'],
    'phase': job['phase'],
    'detailCode': job['detailCode'],
    'updatedAt': job['updatedAt'],
    'installationId': job['installationId'],
  };

  /// The signed release row this host would install, or a typed refusal.
  ({
    String version,
    String name,
    int size,
    String sha256,
    List<Uri> sources,
    bool safeDowngrade,
  })
  _target(Map<String, Object?> manifest, String releaseId) {
    const unsupported = DesktopUpdaterUnavailable(
      'desktop-update-helper-or-release-unsupported',
    );
    final host = this.host!;
    final advert = manifest['standaloneUpdater'];
    final updater = manifest['updater'];
    final version = manifest['version'];
    if (advert is! Map ||
        advert['schemaVersion'] != 1 ||
        updater is! Map ||
        version is! String ||
        !stableReleaseVersionPattern.hasMatch(version)) {
      throw unsupported;
    }
    final minimum = advert['minimumHelperVersion'];
    final floor = minimum is String
        ? compareStableReleaseVersions(standaloneHelperVersion, minimum)
        : null;
    final row = (advert['hosts'] as Map?)?[host];
    final capabilities = row is Map ? row['capabilities'] : null;
    if (floor == null ||
        floor < 0 ||
        capabilities is! List ||
        !_requiredCapabilities.every(capabilities.contains)) {
      throw unsupported;
    }
    if (updater['releaseId'] != releaseId) {
      throw const DesktopUpdaterUnavailable('desktop-update-target-changed');
    }
    final client = (manifest['desktopClients'] as Map?)?[host];
    final name = _assetName(host, version);
    if (client is! Map) throw unsupported;
    final size = client['size'];
    final sha256 = client['sha256'];
    final url = client['url'] is String
        ? Uri.tryParse(client['url']! as String)
        : null;
    // The digest decides what is installed; the URL is only a transport, as
    // in the bundled helper. It must still name this asset over HTTPS.
    if (client['name'] != name ||
        client['version'] != version ||
        size is! int ||
        size <= 0 ||
        size > _maxArchiveBytes ||
        sha256 is! String ||
        !_sha256Hex.hasMatch(sha256) ||
        url == null ||
        url.scheme != 'https' ||
        url.userInfo.isNotEmpty ||
        url.pathSegments.lastOrNull != name) {
      throw const DesktopUpdaterUnavailable('release-identity-invalid');
    }
    final newer = compareStableReleaseVersions(version, this.version);
    if (newer == null || newer <= 0) {
      throw const DesktopUpdaterUnavailable('desktop-update-not-newer');
    }
    return (
      version: version,
      name: name,
      size: size,
      sha256: sha256,
      // The mirror first, then GitHub, then the manifest's own URL if it is
      // neither; each copy is admitted only by the signed size and digest.
      sources: {
        for (final source in sources) source.assetUri(version, name),
        url,
      }.toList(),
      safeDowngrade: updater['safeDowngrade'] == true,
    );
  }

  /// Downloads, verifies and stages next to the root while the app runs on.
  @override
  Future<Map<String, dynamic>> prepare(String id, String releaseId) async {
    final dir = await _jobDir(id);
    final existing = await _readJob(id);
    if (existing != null) {
      if (existing['releaseId'] != releaseId) {
        throw const DesktopUpdaterUnavailable(
          'desktop-update-idempotency-conflict',
        );
      }
      // A preparation this process is not running died with an earlier one;
      // it never reached the install root, so it starts again.
      if (existing['phase'] != 'preparing' || _preparing.contains(id)) {
        return status(id);
      }
    }
    _preparing.add(id);
    try {
      return await _prepare(id, releaseId, dir);
    } finally {
      _preparing.remove(id);
    }
  }

  Future<Map<String, dynamic>> _prepare(
    String id,
    String releaseId,
    String dir,
  ) async {
    final current = await installation();
    if (current.kind != ClientInstallationKind.standalone) {
      throw DesktopUpdaterUnavailable(
        current.reason ?? 'desktop-update-setup-required',
      );
    }
    final target = _target(await fetchManifest(), releaseId);
    final root = current.root!;
    final stage = p.join(p.dirname(root), '.cosyncing-client.staging-$id');
    final receipt = (await _readReceipt())!;
    await Directory(dir).create(recursive: true);
    final job = <String, dynamic>{
      'schemaVersion': 1,
      'id': id,
      'releaseId': releaseId,
      'version': target.version,
      'from': version,
      'host': host,
      'root': root,
      'executable': _executableInRoot(host!),
      'previousSha256': receipt['executableSha256'],
      'installationId': receipt['installationId'],
      'safeDowngrade': target.safeDowngrade,
      'stage': stage,
    };
    await _writeJob(job, 'preparing', 'downloading');
    try {
      final archive = File(p.join(dir, 'client.archive'));
      // Each source is only a transport: a wrong or failed copy costs the next
      // source, and only the signed size and digest admit the bytes.
      var verified = false;
      var refusal = 'desktop-update-download-failed';
      for (final source in target.sources) {
        try {
          await download(source, archive, target.size);
          if (archive.lengthSync() == target.size &&
              (await sha256StreamDigest(archive.openRead())).digest ==
                  'sha256:${target.sha256}') {
            verified = true;
            break;
          }
          refusal = 'desktop-client-digest-mismatch';
        } on DesktopUpdaterUnavailable catch (error) {
          refusal = error.detailCode;
        } on Object {
          refusal = 'desktop-update-download-failed';
        }
      }
      if (!verified) throw DesktopUpdaterUnavailable(refusal);
      await _deleteTree(stage);
      await Directory(stage).create();
      await _extract(archive.path, stage);
      final candidate = await _validateStage(stage, target.version);
      final cancelled = await _readJob(id);
      if (cancelled?['phase'] == 'cancelled') {
        await _deleteTree(stage);
        return _public(cancelled!);
      }
      job
        ..['candidate'] = candidate
        ..['candidateSha256'] = await _digest(
          p.join(candidate, _executableInRoot(host!)),
        );
      await _writeJob(job, 'ready', 'prepared');
      return _public(job);
    } on Object catch (error) {
      await _deleteTree(stage);
      final code = error is DesktopUpdaterUnavailable
          ? error.detailCode
          : 'desktop-update-download-failed';
      await _writeJob(job, 'failed', code);
      throw DesktopUpdaterUnavailable(code);
    }
  }

  /// The archive's digest is signed, so these are the release's own bytes;
  /// the walk in [_validateStage] still refuses anything but one plain tree.
  Future<void> _extract(String archive, String stage) async {
    final ProcessResult result;
    switch (host) {
      case 'macos-arm64':
        result = await Process.run('/usr/bin/ditto', [
          '-x',
          '-k',
          archive,
          stage,
        ]).timeout(const Duration(minutes: 5));
      case 'windows-x64':
        final system = environment['SystemRoot'] ?? environment['WINDIR'];
        if (system == null) {
          throw const DesktopUpdaterUnavailable(
            'desktop-client-archive-extraction-failed',
          );
        }
        result = await Process.run(
          p.join(system, 'System32', 'tar.exe'),
          ['-xf', archive, '-C', stage],
        ).timeout(const Duration(minutes: 5));
      default:
        final tar = ['/usr/bin/tar', '/bin/tar'].firstWhere(
          (path) => File(path).existsSync(),
          orElse: () => 'tar',
        );
        result = await Process.run(tar, [
          '-xzf',
          archive,
          '-C',
          stage,
        ]).timeout(const Duration(minutes: 5));
    }
    if (result.exitCode != 0) {
      throw const DesktopUpdaterUnavailable(
        'desktop-client-archive-extraction-failed',
      );
    }
  }

  /// One application tree with the expected executable and version identity;
  /// no links except internal macOS bundle links.
  Future<String> _validateStage(String stage, String target) async {
    final host = this.host!;
    final roots = Directory(stage).listSync(followLinks: false);
    if (roots.length != 1 ||
        roots.single is! Directory ||
        (host == 'macos-arm64' &&
            p.basename(roots.single.path) != 'Cosyncing.app')) {
      throw const DesktopUpdaterUnavailable(
        'desktop-client-archive-layout-invalid',
      );
    }
    final candidate = roots.single.path;
    var count = 0;
    await for (final entry in Directory(
      candidate,
    ).list(recursive: true, followLinks: false)) {
      if (++count > 100000) {
        throw const DesktopUpdaterUnavailable(
          'desktop-client-archive-too-large',
        );
      }
      if (entry is Link) {
        final link = await entry.target();
        final resolved = p.normalize(p.join(p.dirname(entry.path), link));
        if (host != 'macos-arm64' ||
            p.isAbsolute(link) ||
            !p.isWithin(candidate, resolved)) {
          throw const DesktopUpdaterUnavailable(
            'desktop-client-link-unsafe',
          );
        }
      } else if (entry is! File && entry is! Directory) {
        throw const DesktopUpdaterUnavailable('desktop-client-path-unsafe');
      }
    }
    final exe = p.join(candidate, _executableInRoot(host));
    if (FileSystemEntity.typeSync(exe, followLinks: false) !=
            FileSystemEntityType.file ||
        (!_windows && File(exe).statSync().mode & 0x49 == 0)) {
      throw const DesktopUpdaterUnavailable(
        'desktop-client-executable-invalid',
      );
    }
    Object? identity;
    try {
      final file = File(p.join(candidate, _versionFile(host)));
      if (file.lengthSync() > 16384) throw const FormatException();
      identity = jsonDecode(await file.readAsString());
    } on Object {
      identity = null;
    }
    if (identity is! Map ||
        identity['app_name'] != 'cosyncing_client' ||
        identity['package_name'] != 'cosyncing_client' ||
        identity['version'] != target) {
      throw const DesktopUpdaterUnavailable(
        'desktop-client-archive-identity-invalid',
      );
    }
    if (host == 'macos-arm64') await _admitMacBundle(candidate);
    return candidate;
  }

  /// The bundle identity, the signature and no quarantine, before the
  /// candidate may replace anything. These are the signed release's verified
  /// bytes, so clearing quarantine releases what was already checked; a
  /// quarantined or badly signed bundle would otherwise be stopped by
  /// Gatekeeper or the kernel after the swap, where only rollback recovers.
  Future<void> _admitMacBundle(String candidate) async {
    const limit = Duration(minutes: 2);
    final bundle = await Process.run('/usr/bin/plutil', [
      '-extract',
      'CFBundleIdentifier',
      'raw',
      '-o',
      '-',
      p.join(candidate, 'Contents', 'Info.plist'),
    ]).timeout(limit);
    if (bundle.exitCode != 0 ||
        (bundle.stdout as String).trim() != _macBundleId) {
      throw const DesktopUpdaterUnavailable(
        'desktop-client-archive-identity-invalid',
      );
    }
    // The app writes the archive itself, so nothing should be quarantined;
    // an attribute carried inside the archive is removed all the same.
    await Process.run('/usr/bin/xattr', [
      '-dr',
      'com.apple.quarantine',
      candidate,
    ]).timeout(limit);
    final quarantine = await Process.run('/usr/bin/xattr', [
      '-p',
      'com.apple.quarantine',
      candidate,
    ]).timeout(limit);
    if (quarantine.exitCode == 0) {
      throw const DesktopUpdaterUnavailable('desktop-client-quarantined');
    }
    final signature = await Process.run('/usr/bin/codesign', [
      '--verify',
      '--deep',
      candidate,
    ]).timeout(limit);
    if (signature.exitCode != 0) {
      throw const DesktopUpdaterUnavailable('desktop-client-signature-invalid');
    }
  }

  /// Hands the staged tree to the detached helper and returns once it has
  /// recorded this process as the one it waits for. The caller then quits.
  @override
  Future<Map<String, dynamic>> arm(String id) async {
    final job = await _readJob(id);
    if (job == null) {
      throw const DesktopUpdaterUnavailable('desktop-update-job-not-found');
    }
    if (job['phase'] != 'ready' || await _readHelperState(id) != null) {
      return status(id);
    }
    final current = await installation();
    final candidate = job['candidate'] as String?;
    if (current.kind != ClientInstallationKind.standalone ||
        !_same(current.root!, job['root']! as String)) {
      throw const DesktopUpdaterUnavailable('update-source-changed');
    }
    if (candidate == null ||
        await _digest(p.join(candidate, job['executable']! as String)) !=
            job['candidateSha256']) {
      throw const DesktopUpdaterUnavailable('desktop-update-stage-changed');
    }
    final dir = await _jobDir(id);
    final root = job['root']! as String;
    final retired = p.join(p.dirname(root), '.cosyncing-client.retired-$id');
    final ack = File(p.join(dir, 'startup.ack'));
    if (ack.existsSync()) await ack.delete();
    if (_windows) {
      await _launchWindowsHelper(dir, job, candidate, retired);
    } else {
      final script = p.join(dir, 'helper.sh');
      await File(
        script,
      ).writeAsString(await helperScript('standalone-helper.sh'), flush: true);
      await Process.start(
        '/bin/sh',
        [
          script,
          dir,
          '$pid',
          root,
          candidate,
          retired,
          job['executable']! as String,
          if (host == 'macos-arm64') 'macos' else 'exec',
          if (job['safeDowngrade'] == true) '1' else '0',
          job['version']! as String,
          '${exitWait.inSeconds}',
          '${startWait.inSeconds}',
        ],
        // The helper never holds the install root as its working directory,
        // or Windows would refuse to rename it.
        workingDirectory: dir,
        mode: ProcessStartMode.detached,
      );
    }
    final deadline = _now().add(armWait);
    while (true) {
      final helper = await _readHelperState(id);
      if (helper != null) return status(id);
      if (!_now().isBefore(deadline)) {
        throw const DesktopUpdaterUnavailable(
          'desktop-update-runner-unavailable',
        );
      }
      // Bounded observation of the helper's first state write.
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
  }

  Future<void> _launchWindowsHelper(
    String dir,
    Map<String, dynamic> job,
    String candidate,
    String retired,
  ) async {
    final payload = p.join(dir, 'helper.json');
    await _writeJson(payload, {
      'job': dir,
      'appPid': pid,
      'root': job['root'],
      'candidate': candidate,
      'retired': retired,
      'executable': job['executable'],
      'safe': job['safeDowngrade'] == true,
      'version': job['version'],
      'exitWait': exitWait.inSeconds,
      'startWait': startWait.inSeconds,
    });
    final body = await helperScript('standalone-helper.ps1');
    final script = "\$PayloadPath = '${payload.replaceAll("'", "''")}'\n$body";
    final units = script.codeUnits;
    final bytes = Uint8List(units.length * 2);
    for (var i = 0; i < units.length; i++) {
      bytes[2 * i] = units[i] & 0xff;
      bytes[2 * i + 1] = units[i] >> 8;
    }
    final system = environment['SystemRoot'] ?? environment['WINDIR'] ?? '';
    await Process.start(
      p.join(
        system,
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      ),
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-EncodedCommand',
        base64Encode(bytes),
      ],
      workingDirectory: dir,
      mode: ProcessStartMode.detached,
    );
  }

  /// The job's truth: the helper's terminal state when it has one, otherwise
  /// what the install root itself proves once the helper's budget is spent.
  @override
  Future<Map<String, dynamic>> status(String id) async {
    final job = await _readJob(id);
    if (job == null) {
      throw const DesktopUpdaterUnavailable('desktop-update-job-not-found');
    }
    if (_terminal.contains(job['phase'])) return _public(job);
    final dir = await _jobDir(id);
    final helper = await _readHelperState(id);
    if (helper == null) return _public(job);
    final phase = helper['phase']!;
    if (_terminal.contains(phase)) {
      await _settle(job, phase, helper['detail'] ?? 'helper-finished');
      return _public(job);
    }
    final written = File(p.join(dir, 'helper.state')).lastModifiedSync();
    final budget = exitWait + startWait + const Duration(seconds: 90);
    if (_now().difference(written) <= budget) {
      job['phase'] = phase;
      job['detailCode'] = helper['detail'];
      return _public(job);
    }
    // The helper died mid-flight. This process is the evidence: running from
    // the root as the candidate means the update landed; running as the
    // previous build with nothing retired means nothing changed.
    final exe = _canonical(executable);
    final root = job['root']! as String;
    final atRoot = _same(p.join(root, job['executable']! as String), exe);
    final digest = atRoot ? await _digest(exe) : null;
    final retired = Directory(
      p.join(p.dirname(root), '.cosyncing-client.retired-$id'),
    );
    if (digest != null && digest == job['candidateSha256']) {
      await _deleteTree(retired.path);
      await _settle(job, 'succeeded', 'app-updated-and-running');
    } else if (digest != null &&
        digest == job['previousSha256'] &&
        !retired.existsSync()) {
      await _settle(job, 'failed', 'helper-interrupted');
    } else {
      await _settle(job, 'needs_attention', 'helper-interrupted');
    }
    return _public(job);
  }

  Future<void> _settle(
    Map<String, dynamic> job,
    String phase,
    String code,
  ) async {
    if (phase != 'needs_attention') {
      await _deleteTree(job['stage'] as String?);
      final archive = File(
        p.join(await _jobDir(job['id']! as String), 'client.archive'),
      );
      if (archive.existsSync()) await archive.delete();
    }
    await _writeJob(job, phase, code);
  }

  @override
  Future<void> cancel(String id) async {
    final job = await _readJob(id);
    if (job == null) {
      throw const DesktopUpdaterUnavailable('desktop-update-job-not-found');
    }
    if (!const ['preparing', 'ready'].contains(job['phase']) ||
        await _readHelperState(id) != null) {
      throw const DesktopUpdaterUnavailable('desktop-update-cannot-cancel');
    }
    await _deleteTree(job['stage'] as String?);
    await _writeJob(job, 'cancelled', 'cancelled-before-commit');
  }

  /// A downloaded copy's helper waits for this app only; it never ends
  /// another process, so there is nothing here to force quit.
  @override
  Future<void> forceQuitOthers(String id) async =>
      throw const DesktopUpdaterUnavailable('desktop-update-unsupported');

  /// The relaunched build reports its own start, after storage and the first
  /// frame, into its own job only.
  @override
  Future<void> acknowledgeStartup(String version) async {
    final job =
        environment['COSYNCING_STANDALONE_UPDATE_JOB'] ??
        await launchJobArgument?.call();
    if (job == null || !_jobId.hasMatch(p.basename(job))) return;
    final jobs = p.join(await stateRoot(), 'jobs');
    if (!_same(p.dirname(p.normalize(job)), jobs) ||
        !File(p.join(job, 'job.json')).existsSync()) {
      return;
    }
    final ack = p.join(job, 'startup.ack');
    final temporary = File('$ack.${_randomId()}');
    await temporary.writeAsString('$pid $version\n', flush: true);
    await temporary.rename(ack);
    // Give the helper its moment to accept this start, so the Updates screen
    // opened next already reads a settled job and a rebound receipt.
    final id = p.basename(job);
    final deadline = _now().add(armWait);
    while (_now().isBefore(deadline)) {
      final phase = (await _readHelperState(id))?['phase'];
      if (_terminal.contains(phase)) break;
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
    await installation();
  }

  // ------------------------------------------------------------------ helpers

  Future<String> _digest(String path) async =>
      (await sha256StreamDigest(File(path).openRead())).digest.substring(7);

  Future<void> _deleteTree(String? path) async {
    if (path == null) return;
    final directory = Directory(path);
    if (directory.existsSync()) await directory.delete(recursive: true);
  }

  Future<void> _writeJson(String path, Map<String, dynamic> value) async {
    await Directory(p.dirname(path)).create(recursive: true);
    final temporary = File('$path.${_randomId()}');
    await temporary.writeAsString(jsonEncode(value), flush: true);
    await temporary.rename(path);
  }

  static String _randomId() {
    final random = Random.secure();
    final bytes = List<int>.generate(16, (_) => random.nextInt(256));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    final hex = bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
    return '${hex.substring(0, 8)}-${hex.substring(8, 12)}-'
        '${hex.substring(12, 16)}-${hex.substring(16, 20)}-'
        '${hex.substring(20)}';
  }
}
