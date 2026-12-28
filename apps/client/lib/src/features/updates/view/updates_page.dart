import 'dart:async';

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/settings/view/native_client_update_settings_section.dart';
import 'package:cosyncing_client/src/features/settings/view/settings_common.dart';
import 'package:cosyncing_client/src/features/updates/controller/updates_controller.dart';
import 'package:cosyncing_client/src/platform/harmonyos/app_update.dart';
import 'package:cosyncing_client/src/platform/harmonyos/harmonyos.dart';
import 'package:cosyncing_client/src/platform/update/android_client_update.dart';
import 'package:cosyncing_client/src/platform/update/android_update_operation.dart';
import 'package:cosyncing_client/src/platform/update/desktop_client_update_provider.dart';
import 'package:cosyncing_client/src/platform/update/native_client_update.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// One review surface for this installation and explicitly selected servers.
class UpdatesPage extends ConsumerStatefulWidget {
  /// Opens Updates, optionally focused on a saved server for review.
  const UpdatesPage({this.profileId, super.key});

  /// Saved server to bring into view; this never changes the active server.
  final String? profileId;
  @override
  ConsumerState<UpdatesPage> createState() => _UpdatesPageState();
}

class _UpdatesPageState extends ConsumerState<UpdatesPage> {
  final _selected = <String>{};
  final _serverKeys = <String, GlobalKey>{};
  bool _initializedSelection = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      unawaited(
        _run(() async {
          if (ref.read(clientTargetPlatformProvider) ==
              TargetPlatform.android) {
            unawaited(
              ref
                  .read(androidUpdateOperationProvider.notifier)
                  .reconcile()
                  .catchError((Object _) {}),
            );
          }
          await ref.read(updatesControllerProvider.future);
          await ref.read(updatesControllerProvider.notifier).refresh();
          if (!mounted) return;
          WidgetsBinding.instance.addPostFrameCallback((_) {
            if (!mounted) return;
            final target = _serverKeys[widget.profileId]?.currentContext;
            if (target != null) unawaited(Scrollable.ensureVisible(target));
          });
        }),
      );
    });
  }

  Future<void> _run(Future<void> Function() action) async {
    try {
      await action();
    } on Object {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(AppLocalizations.of(context).updatesFailed),
        ),
      );
    }
  }

  /// The page's one refresh: this app's release check and every server.
  Future<void> _checkAll() async {
    final platform = ref.read(clientTargetPlatformProvider);
    if (!ref.read(clientIsWebProvider) && isHarmonyPlatform(platform)) {
      ref.invalidate(harmonyUpdateAvailableProvider);
    } else if (supportsNativeClientUpdates(
      platform,
      isWeb: ref.read(clientIsWebProvider),
    )) {
      unawaited(
        (platform == TargetPlatform.android
                ? ref
                      .read(androidClientUpdateControllerProvider.notifier)
                      .check()
                : ref
                      .read(desktopClientUpdateControllerProvider.notifier)
                      .check())
            .catchError((Object _) {}),
      );
    }
    await ref.read(updatesControllerProvider.notifier).refresh();
  }

  Future<void> _retryLoad() async {
    ref.invalidate(updatesControllerProvider);
    await ref.read(updatesControllerProvider.future);
    await ref.read(updatesControllerProvider.notifier).refresh();
  }

  Future<void> _openReview({
    Set<String> servers = const {},
    bool app = false,
  }) async {
    final controller = ref.read(updatesControllerProvider.notifier);
    final targets = Set<String>.of(servers);
    var includeApp = app;
    final acknowledged = <String>{};
    unawaited(_run(() => controller.review(targets, app: includeApp)));
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (sheetContext) => StatefulBuilder(
        builder: (context, setSheetState) => Consumer(
          builder: (context, ref, _) {
            final l = AppLocalizations.of(context);
            final data = ref.watch(updatesControllerProvider).valueOrNull;
            if (data == null) {
              return Padding(
                padding: const EdgeInsets.all(24),
                child: Text(l.updatesPreparing),
              );
            }
            final required = data.review
                .expand((step) => step.acknowledgements)
                .toSet();
            return SafeArea(
              child: SingleChildScrollView(
                key: const Key('updates-confirmation'),
                padding: EdgeInsets.fromLTRB(
                  24,
                  8,
                  24,
                  24 + MediaQuery.viewInsetsOf(context).bottom,
                ),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Text(
                      app
                          ? l.updatesUpdateApp
                          : includeApp
                          ? l.updatesUpdateAppAndServers(targets.length)
                          : l.updatesUpdateServers(targets.length),
                      style: Theme.of(context).textTheme.titleMedium,
                    ),
                    const SizedBox(height: 16),
                    if (!app && data.appAvailable)
                      CheckboxListTile(
                        key: const Key('updates-include-app'),
                        contentPadding: EdgeInsets.zero,
                        value: includeApp,
                        title: Text(l.updatesIncludeApp),
                        onChanged: data.working
                            ? null
                            : (value) {
                                if (ref
                                        .read(updatesControllerProvider)
                                        .valueOrNull
                                        ?.working ??
                                    true) {
                                  return;
                                }
                                final next = value!;
                                setSheetState(() {
                                  includeApp = next;
                                  acknowledged.clear();
                                });
                                unawaited(
                                  _run(
                                    () => controller.review(
                                      targets,
                                      app: next,
                                    ),
                                  ),
                                );
                              },
                      ),
                    if (data.working) Text(l.updatesPreparing),
                    if (data.error != null) Text(_errorMessage(l, data.error!)),
                    for (final step in data.review)
                      ListTile(
                        contentPadding: EdgeInsets.zero,
                        title: Text(step.label),
                        subtitle: Text(
                          l.updatesVersionChange(
                            step.from ?? l.updatesUnknown,
                            step.to,
                          ),
                        ),
                      ),
                    for (final ack in required)
                      CheckboxListTile(
                        key: Key('updates-ack-$ack'),
                        contentPadding: EdgeInsets.zero,
                        title: Text(_acknowledgement(l, ack)),
                        value: acknowledged.contains(ack),
                        onChanged: data.working
                            ? null
                            : (value) => setSheetState(() {
                                if (value!) {
                                  acknowledged.add(ack);
                                } else {
                                  acknowledged.remove(ack);
                                }
                              }),
                      ),
                    const SizedBox(height: 16),
                    Wrap(
                      alignment: WrapAlignment.end,
                      spacing: 8,
                      children: [
                        TextButton(
                          onPressed: () => Navigator.pop(sheetContext),
                          child: Text(l.cancel),
                        ),
                        FilledButton(
                          key: const Key('updates-apply'),
                          onPressed:
                              data.working ||
                                  data.error != null ||
                                  data.review.isEmpty ||
                                  !acknowledged.containsAll(required)
                              ? null
                              : () {
                                  final consent = Set<String>.of(acknowledged);
                                  Navigator.pop(sheetContext);
                                  unawaited(
                                    _run(() => controller.confirm(consent)),
                                  );
                                },
                          child: Text(l.updatesInstall),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            );
          },
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final value = ref.watch(updatesControllerProvider);
    final controller = ref.read(updatesControllerProvider.notifier);
    final active = ref.watch(activeBrokerProfileProvider)?.id;
    final current = value.valueOrNull;
    return Scaffold(
      appBar: AppBar(
        title: Text(l.updatesTitle),
        actions: [
          IconButton(
            key: const Key('updates-check'),
            tooltip: l.settingsAndroidAppUpdateCheckAction,
            onPressed: current == null || current.checking || current.working
                ? null
                : () => unawaited(_run(_checkAll)),
            icon: const Icon(Icons.refresh, size: 18),
          ),
          const SizedBox(width: 8),
        ],
      ),
      body: value.when(
        loading: () => Center(child: Text(l.settingsAndroidAppUpdateChecking)),
        error: (_, _) => Center(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(l.updatesNeedsAttention),
              const SizedBox(height: 12),
              TextButton(
                key: const Key('updates-retry'),
                onPressed: () => unawaited(_run(_retryLoad)),
                child: Text(l.retry),
              ),
            ],
          ),
        ),
        data: (data) {
          if (!data.checking) {
            final available = data.servers
                .where((row) => row.available)
                .map((row) => row.profile.id)
                .toSet();
            _selected.retainAll(available);
          }
          if (!_initializedSelection &&
              !data.checking &&
              (data.manifest != null ||
                  data.servers.any((r) => r.check != null))) {
            _initializedSelection = true;
            for (final row in data.servers) {
              if (row.profile.id == (widget.profileId ?? active) &&
                  row.available) {
                _selected.add(row.profile.id);
              }
            }
          }
          final native = supportsNativeClientUpdates(
            ref.watch(clientTargetPlatformProvider),
            isWeb: ref.watch(clientIsWebProvider),
          );
          final multiple =
              data.servers.where((row) => row.available).length > 1;
          final lastChecked = data.servers
              .where((row) => row.error == null)
              .map((row) => row.lastSeen)
              .whereType<DateTime>()
              .fold<DateTime?>(
                null,
                (latest, at) =>
                    latest == null || at.isAfter(latest) ? at : latest,
              );
          // Servers with an update lead, so the bulk action sits right
          // under the rows it applies to.
          final rows = [
            ...data.servers.where((row) => row.available),
            ...data.servers.where((row) => !row.available),
          ];
          final availableIds = [
            for (final row in rows)
              if (row.available) row.profile.id,
          ];
          final updatesEnabled =
              !data.working && !data.checking && !data.unfinished;
          return SettingsPageBody(
            children: [
              if (data.error != null) ...[
                const SizedBox(height: 16),
                Text(
                  _errorMessage(l, data.error!),
                ),
                ExpansionTile(
                  title: Text(l.updatesDetails),
                  children: [SelectableText(data.error!)],
                ),
              ],
              if (data.unfinished) _operation(l, data, controller),
              if (native) ...[
                SettingsSection(
                  title: l.updatesThisApp,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (isHarmonyPlatform(
                        ref.watch(clientTargetPlatformProvider),
                      ))
                        const NativeClientUpdateSettingsSection()
                      else if (data.appAvailable)
                        SettingsRow(
                          key: const Key('updates-app-available'),
                          stackTrailing: true,
                          title: Text(
                            l.updatesAppVersions(
                              '${data.local?['version']}',
                              '${data.manifest?['version']}',
                            ),
                          ),
                          subtitle: Text(l.updatesAppCloses),
                          trailing: FilledButton.tonal(
                            key: const Key('updates-update-app'),
                            onPressed:
                                data.working || data.unfinished || data.checking
                                ? null
                                : () => unawaited(_openReview(app: true)),
                            child: Text(l.updatesUpdateApp),
                          ),
                        )
                      else ...[
                        NativeClientUpdateSettingsSection(
                          installedWithServer: data.installedWithServer,
                        ),
                        if (ref.watch(clientTargetPlatformProvider) ==
                            TargetPlatform.android)
                          const _AndroidUpdateOutcome()
                        else if (data.standaloneEnrollable)
                          SettingsRow(
                            key: const Key('updates-standalone-enrollment'),
                            stackTrailing: true,
                            title: Text(l.updatesStandaloneEnroll),
                            trailing: FilledButton.tonal(
                              key: const Key('updates-enroll-standalone'),
                              onPressed:
                                  data.working ||
                                      data.unfinished ||
                                      data.checking
                                  ? null
                                  : () => unawaited(
                                      _run(controller.enrollStandalone),
                                    ),
                              child: Text(l.updatesStandaloneEnrollAction),
                            ),
                          )
                        // The installer's copy needs guidance only for a
                        // newer release, even when its helper cannot answer.
                        else if (data.localBundled
                            ? data.newerThan(
                                data.local?['version'] as String? ??
                                    ref.watch(desktopClientVersionProvider),
                              )
                            : data.local == null || data.appNewer)
                          Text(
                            _localMessage(l, data),
                            key: const Key('updates-app-guidance'),
                            style: Theme.of(context).textTheme.bodySmall,
                          ),
                      ],
                    ],
                  ),
                ),
              ],
              if (native || data.unfinished) const SizedBox(height: 16),
              Row(
                children: [
                  Expanded(
                    child: SectionHeader(
                      l.updatesServers,
                      color: context.tokens.textPrimary,
                      fontWeight: FontWeight.w600,
                      padding: EdgeInsets.zero,
                    ),
                  ),
                  if (data.checking)
                    Flexible(
                      child: Semantics(
                        liveRegion: true,
                        child: Text(
                          l.settingsAndroidAppUpdateChecking,
                          key: const Key('updates-checking'),
                          style: Theme.of(context).textTheme.bodySmall,
                        ),
                      ),
                    ),
                ],
              ),
              const SizedBox(height: 8),
              if (data.servers.isEmpty) Text(l.updatesNoServers),
              for (final (index, row) in rows.indexed) ...[
                if (index > 0)
                  Divider(height: 16, color: context.tokens.separator),
                KeyedSubtree(
                  key: _serverKeys.putIfAbsent(row.profile.id, GlobalKey.new),
                  child: _serverRow(
                    row,
                    active: row.profile.id == active,
                    multiple: multiple,
                    enabled: updatesEnabled,
                  ),
                ),
                if (multiple && index == availableIds.length - 1)
                  _bulkActions(l, availableIds, enabled: updatesEnabled),
              ],
              if (!data.checking && lastChecked != null)
                Padding(
                  padding: const EdgeInsets.only(top: 12),
                  child: Text(
                    l.updatesLastChecked(
                      MaterialLocalizations.of(context).formatTimeOfDay(
                        TimeOfDay.fromDateTime(lastChecked.toLocal()),
                        alwaysUse24HourFormat:
                            MediaQuery.alwaysUse24HourFormatOf(context),
                      ),
                    ),
                    style: Theme.of(context).textTheme.bodySmall?.copyWith(
                      color: context.tokens.textSecondary,
                    ),
                  ),
                ),
              if (data.operation != null && !data.unfinished) ...[
                const SizedBox(height: 16),
                _operation(l, data, controller),
              ],
            ],
          );
        },
      ),
    );
  }

  Widget _operation(
    AppLocalizations l,
    UpdatesState data,
    UpdatesController controller,
  ) => SettingsSection(
    title: data.unfinished ? l.updatesProgress : l.updatesLastUpdate,
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (data.working && data.unfinished) const LinearProgressIndicator(),
        for (final step
            in (data.operation!['steps']! as List).cast<Map<String, dynamic>>())
          ListTile(
            contentPadding: EdgeInsets.zero,
            title: Text(step['label']! as String),
            subtitle: Text(
              l.updatesProgressVersions(
                '${step['from'] ?? l.updatesUnknown}',
                '${step['to']}',
                _phase(l, step['phase']! as String),
              ),
            ),
          ),
        if (data.unfinished)
          Wrap(
            spacing: 8,
            children: [
              FilledButton.tonal(
                key: const Key('updates-continue'),
                onPressed: data.working
                    ? null
                    : () => unawaited(
                        _run(controller.continueOperation),
                      ),
                child: Text(l.updatesContinue),
              ),
              // Retry is Continue; ending the other copy is
              // offered only once the helper found one.
              if (data.operation!['detailCode'] ==
                  'desktop-client-other-instance')
                TextButton(
                  key: const Key('updates-force-quit-other'),
                  onPressed: data.working
                      ? null
                      : () => unawaited(
                          _run(controller.forceQuitOtherCopies),
                        ),
                  child: Text(l.updatesForceQuitOtherCopy),
                ),
              TextButton(
                key: const Key('updates-cancel'),
                onPressed: data.operation!['cancelRequested'] == true
                    ? null
                    : () => unawaited(_run(controller.cancel)),
                child: Text(l.cancel),
              ),
            ],
          ),
      ],
    ),
  );

  Widget _bulkActions(
    AppLocalizations l,
    List<String> available, {
    required bool enabled,
  }) {
    final all = available.every(_selected.contains);
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: SizedBox(
        width: double.infinity,
        child: Wrap(
          alignment: WrapAlignment.spaceBetween,
          crossAxisAlignment: WrapCrossAlignment.center,
          spacing: 8,
          runSpacing: 8,
          children: [
            TextButton(
              key: const Key('updates-select-all'),
              onPressed: !enabled
                  ? null
                  : () {
                      ref
                          .read(updatesControllerProvider.notifier)
                          .discardReview();
                      setState(() {
                        if (all) {
                          _selected.clear();
                        } else {
                          _selected.addAll(available);
                        }
                      });
                    },
              child: Text(all ? l.updatesSelectNone : l.updatesSelectAll),
            ),
            if (_selected.isNotEmpty)
              FilledButton(
                key: const Key('updates-review'),
                onPressed: enabled
                    ? () => unawaited(_openReview(servers: _selected))
                    : null,
                child: Text(l.updatesUpdateServers(_selected.length)),
              ),
          ],
        ),
      ),
    );
  }

  Widget _serverRow(
    UpdateServerRow row, {
    required bool active,
    required bool multiple,
    required bool enabled,
  }) {
    final l = AppLocalizations.of(context);
    final tokens = context.tokens;
    final id = row.profile.id;
    final server = row.profile;
    final manual =
        row.error == null &&
        row.check?.status == 'update-available' &&
        row.check?.available != null &&
        !row.available;
    final status = _serverStatus(l, row);
    final current = row.error == null && row.check?.status == 'current';
    final version = row.inventory?.broker.running.version;
    // "This app" already covers the computer this app runs on.
    final olderApp =
        row.inventory?.installationId ==
            ref
                .watch(updatesControllerProvider)
                .valueOrNull
                ?.local?['installationId']
        ? null
        : row.olderDesktopApp;
    final title = Wrap(
      spacing: 8,
      runSpacing: 4,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        Text(
          server.displayName,
          style: Theme.of(context).textTheme.bodyMedium?.copyWith(
            fontWeight: FontWeight.w600,
          ),
        ),
        if (active) MetadataChip(label: l.brokerProfileActive),
      ],
    );
    final details = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          server.displayAddress,
          style: Theme.of(
            context,
          ).textTheme.bodySmall?.copyWith(color: tokens.textSecondary),
        ),
        if (row.error != 'not-checked') ...[
          const SizedBox(height: 4),
          Wrap(
            spacing: 8,
            runSpacing: 4,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              if (current && version != null) Text(version),
              if (current)
                StatusPill(
                  label: status,
                  color: tokens.statusWorking,
                  dense: true,
                )
              else
                Text(
                  status,
                  style: Theme.of(context).textTheme.bodySmall?.copyWith(
                    color: row.available ? tokens.accent : tokens.textSecondary,
                    fontWeight: row.available ? FontWeight.w600 : null,
                  ),
                ),
            ],
          ),
        ],
      ],
    );
    final rowKey = Key('updates-server-$id');
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (multiple && row.available)
          CheckboxListTile(
            key: rowKey,
            contentPadding: EdgeInsets.zero,
            controlAffinity: ListTileControlAffinity.leading,
            value: _selected.contains(id),
            onChanged: !enabled
                ? null
                : (value) {
                    ref
                        .read(updatesControllerProvider.notifier)
                        .discardReview();
                    setState(() {
                      if (value!) {
                        _selected.add(id);
                      } else {
                        _selected.remove(id);
                      }
                    });
                  },
            title: title,
            subtitle: details,
          )
        else
          SettingsRow(
            key: rowKey,
            title: title,
            subtitle: details,
            stackTrailing: true,
            trailing: !row.available
                ? null
                : FilledButton(
                    key: const Key('updates-review'),
                    onPressed: enabled
                        ? () => unawaited(_openReview(servers: {id}))
                        : null,
                    child: Text(l.updatesUpdateServer),
                  ),
          ),
        if (manual) ...[
          const SizedBox(height: 4),
          Text(
            l.updatesServerManual,
            style: Theme.of(context).textTheme.bodySmall,
          ),
          for (final blocker in row.inventory!.broker.blockers) ...[
            const SizedBox(height: 4),
            Text(
              blocker.detail,
              style: Theme.of(
                context,
              ).textTheme.bodySmall?.copyWith(color: tokens.textSecondary),
            ),
            if (blocker.guidance != null)
              Text(
                blocker.guidance!,
                style: Theme.of(
                  context,
                ).textTheme.bodySmall?.copyWith(color: tokens.textSecondary),
              ),
          ],
        ],
        if (olderApp != null) ...[
          const SizedBox(height: 4),
          Text(
            l.updatesServerAppOlder(olderApp),
            key: Key('updates-server-app-older-$id'),
            style: Theme.of(
              context,
            ).textTheme.bodySmall?.copyWith(color: tokens.textSecondary),
          ),
        ],
        if (row.history.isNotEmpty)
          ExpansionTile(
            tilePadding: EdgeInsets.zero,
            dense: true,
            title: Text(
              l.updatesHistory,
              style: Theme.of(
                context,
              ).textTheme.bodySmall?.copyWith(color: tokens.textSecondary),
            ),
            children: [
              for (final job in row.history)
                ListTile(
                  key: Key('updates-history-${job.jobId}'),
                  contentPadding: EdgeInsets.zero,
                  title: Text(_historyResult(l, job.result)),
                  subtitle: Tooltip(
                    message: job.releaseId,
                    child: Text(
                      l.updatesHistoryEntry(
                        _releaseVersion(job.releaseId),
                        _finishedAt(job.finishedAt),
                      ),
                    ),
                  ),
                ),
            ],
          ),
      ],
    );
  }

  String _historyResult(AppLocalizations l, String result) => switch (result) {
    'complete' => l.updatesSucceeded,
    'cancelled' => l.canceled,
    'failed' => l.failed,
    _ => l.updatesNeedsAttention,
  };

  /// `rel-1.2.3+build` reads as `1.2.3`; the tooltip keeps the full id.
  static String _releaseVersion(String releaseId) =>
      releaseId.replaceFirst('rel-', '').split('+').first;

  String _finishedAt(DateTime at) {
    final local = at.toLocal();
    final material = MaterialLocalizations.of(context);
    final time = material.formatTimeOfDay(
      TimeOfDay.fromDateTime(local),
      alwaysUse24HourFormat: MediaQuery.alwaysUse24HourFormatOf(context),
    );
    return '${material.formatMediumDate(local)} $time';
  }

  String _serverStatus(AppLocalizations l, UpdateServerRow row) {
    if (row.error == 'legacy') return l.updatesLegacy;
    if (row.error == 'permission-required') return l.updatesPermission;
    if (row.error != null) {
      return row.lastSeen == null
          ? l.updatesUnknown
          : l.updatesOffline(
              row.inventory?.broker.running.version ?? l.updatesUnknown,
            );
    }
    if (row.check?.status == 'update-available' &&
        row.check?.available != null) {
      final from = row.inventory?.broker.running.version ?? l.updatesUnknown;
      return l.updatesVersionChange(
        from,
        row.check!.available!.version ?? l.updatesUnknown,
      );
    }
    return row.check?.status == 'current'
        ? l.updatesCurrent
        : l.updatesCheckFailed;
  }

  String _localMessage(AppLocalizations l, UpdatesState data) =>
      switch (data.localError) {
        'desktop-update-restart-required' => l.updatesRestartToFinish,
        'check-failed' => l.updatesCheckFailed,
        'standalone-location-protected' => l.updatesStandaloneProtected,
        'standalone-packaged' => l.updatesStandalonePackaged,
        'standalone-translocated' ||
        'standalone-read-only' => l.updatesStandaloneMove,
        _ when data.localBundled => l.updatesInstalledWithServer,
        _ when data.local == null => l.updatesSetup,
        _ => l.updatesManual,
      };

  String _errorMessage(AppLocalizations l, String code) => switch (code) {
    'update-status-unknown' => l.updatesStatusUnknown,
    'swap-refused' => l.updatesSwapRefused,
    'desktop-client-other-instance' => l.updatesOtherCopyRunning,
    'update-older-server' => l.updatesOlderServer,
    'UPDATE_PERMISSION_REQUIRED' => l.updatesPairingChanged,
    'permission-required' || 'update-permission-denied' => l.updatesPermission,
    _ => l.updatesReviewChanged,
  };

  String _acknowledgement(AppLocalizations l, String ack) => switch (ack) {
    'app-will-close' => l.updatesAppCloses,
    'server-will-disconnect' => l.updatesServerDisconnects,
    'interruption-during-work' => l.updatesBusy,
    'compatibility-unconfirmed' => l.updatesCompatibilityUnknown,
    'unselected-servers-unusable' => l.updatesOtherServers,
    'other-clients-will-be-excluded' => l.updatesOtherClients,
    _ => l.updatesReviewChanged,
  };

  String _phase(AppLocalizations l, String phase) => switch (phase) {
    'pending' || 'accepted' || 'preparing' => l.updatesPreparing,
    'ready' => l.updatesReady,
    'waiting-for-exit' || 'replacing' || 'applying' => l.updatesApplying,
    'verifying' => l.updatesVerifying,
    'succeeded' => l.updatesSucceeded,
    'rolled_back' => l.updatesRolledBack,
    'needs_attention' => l.updatesNeedsAttention,
    'cancelled' => l.canceled,
    'failed' => l.updatesFailed,
    _ => l.updatesStatusUnknown,
  };
}

/// What became of the last Android update, once it can no longer change on
/// its own. The row above keeps the live download and installer states.
class _AndroidUpdateOutcome extends ConsumerWidget {
  const _AndroidUpdateOutcome();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final operation = ref.watch(androidUpdateOperationProvider).valueOrNull;
    final text = switch (operation?.phase) {
      'installed' => l.updatesAndroidInstalled(operation!.toVersion),
      'not-installed' => l.updatesAndroidNotInstalled(operation!.toVersion),
      'interrupted' => l.updatesAndroidInterrupted(operation!.toVersion),
      _ => null,
    };
    if (text == null) return const SizedBox.shrink();
    return Semantics(
      liveRegion: true,
      child: Text(
        text,
        key: const Key('updates-android-outcome'),
        style: Theme.of(context).textTheme.bodySmall,
      ),
    );
  }
}
