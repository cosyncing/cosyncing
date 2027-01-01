import 'dart:async';
import 'dart:math' as math;

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/app/router/app_routes.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/design/window_size_class.dart';
import 'package:cosyncing_client/src/features/broker_profiles/provider/server_reads.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_list_state.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/overview_quota_preferences.dart';
import 'package:cosyncing_client/src/features/settings/data/managed_runtime_api.dart';
import 'package:cosyncing_client/src/features/settings/view/quota_status_panel.dart';
import 'package:cosyncing_client/src/features/usage/model/multi_server_quota.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

/// Overview's focused quotas; shares normalized presentation and broker reads.
class OverviewQuota extends ConsumerStatefulWidget {
  /// Creates the source-scoped quota section.
  const OverviewQuota({required this.all, super.key});

  /// Include the chosen providers of every saved server.
  final bool all;

  @override
  ConsumerState<OverviewQuota> createState() => _OverviewQuotaState();
}

class _OverviewQuotaState extends ConsumerState<OverviewQuota> {
  final MenuController _menu = MenuController();

  @override
  Widget build(BuildContext context) {
    if (!TickerMode.valuesOf(context).enabled) return const SizedBox.shrink();
    final t = context.tokens;
    final l10n = AppLocalizations.of(context);
    final compact = MediaQuery.sizeOf(context).width < 420;
    final preferences = ref.watch(overviewQuotaPreferencesProvider);
    final selected = preferences.isLoading || preferences.hasError
        ? const <String>[]
        : preferences.valueOrNull ?? const <String>[];
    final active = ref.watch(activeBrokerProfileProvider);
    final source = RosterSource.of(active);
    final TokdashQuotaResponse? quota;
    final VoidCallback? refresh;
    final List<Widget> content;
    if (widget.all) {
      final profiles = ref.watch(savedServersProvider);
      final batch = ref.watch(serverQuotaProvider);
      final snapshot = batch.isReloading || batch.hasError
          ? null
          : batch.valueOrNull;
      quota = snapshot?.reads[source]?.value;
      refresh = () => ref.invalidate(serverQuotaProvider);
      final reports = <ServerQuota>[];
      final notices = <Widget>[];
      final caption = Theme.of(context).textTheme.bodySmall?.copyWith(
        color: t.textSecondary,
      );
      for (final profile in profiles) {
        final owner = RosterSource.ofProfile(profile);
        final read = snapshot?.reads[owner];
        if (read == null || !read.reached) continue;
        final choices = owner == source
            ? selected
            // A server without choices of its own follows the one in use.
            : ref.watch(serverQuotaChoicesProvider(owner)).valueOrNull ??
                  selected;
        final response = read.value;
        final data = response?.data;
        if ((response?.ok ?? true) && data != null && data.enabled) {
          reports.add((
            name: profile.displayName,
            data: data,
            selected: choices,
          ));
        } else if (choices.isNotEmpty) {
          notices.addAll([
            const SizedBox(height: 8),
            Text(profile.displayName, style: caption),
            QuotaStatusPanel(quota: response, embedded: true),
          ]);
        }
      }
      final cards = mergeServerQuotas(reports);
      content = [
        Text(
          [
            l10n.overviewQuotaReporting(reports.length, profiles.length),
            if (batch.isLoading || (snapshot?.pending ?? false))
              l10n.workspaceLoading,
          ].join(' · '),
          key: const Key('server-quota-coverage'),
          style: caption,
        ),
        if (cards.isNotEmpty) ...[
          const SizedBox(height: 8),
          QuotaStatusPanel(cards: cards, embedded: true),
        ],
        ...notices,
        if (batch.hasError) const QuotaStatusPanel(embedded: true),
      ];
    } else {
      final reading = ref.watch(managedRuntimeQuotaProvider);
      quota = reading.isReloading || reading.hasError
          ? null
          : reading.valueOrNull;
      refresh = reading.isLoading
          ? null
          : () => ref.invalidate(managedRuntimeQuotaProvider);
      content = [
        if (selected.isNotEmpty) ...[
          const SizedBox(height: 8),
          QuotaStatusPanel(
            quota: quota,
            loading: reading.isLoading,
            selectedProviders: selected,
            embedded: true,
          ),
        ],
      ];
    }
    final available = <String>{
      ...selected,
      for (final entry
          in (quota?.data?.providers ?? <String, TokdashQuotaProvider>{})
              .entries)
        if (quotaProviderHasPresentation(entry.value)) entry.key,
    }.toList();
    Widget chooser(VoidCallback close) => _QuotaChooser(
      source: source?.storageKey,
      name: widget.all ? active?.displayName : null,
      available: available,
      selected: selected,
      onClose: close,
    );
    return Column(
      key: const Key('workspace-overview-quota'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Wrap(
          alignment: WrapAlignment.spaceBetween,
          crossAxisAlignment: WrapCrossAlignment.center,
          spacing: 16,
          children: [
            SectionHeader(
              l10n.settingsQuotaPanelTitle,
              padding: EdgeInsets.zero,
              color: t.textSecondary,
            ),
            Wrap(
              spacing: 4,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                MenuAnchor(
                  controller: _menu,
                  style: MenuStyle(
                    backgroundColor: WidgetStatePropertyAll(t.surface),
                    side: const WidgetStatePropertyAll(BorderSide.none),
                    shape: WidgetStatePropertyAll(
                      RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(t.radiusMd),
                      ),
                    ),
                  ),
                  builder: (context, controller, child) {
                    final enabled = source != null && !preferences.isLoading;
                    void toggle() {
                      if (WindowSizeClass.of(context) ==
                          WindowSizeClass.compact) {
                        unawaited(
                          showAppSheet<void>(
                            context,
                            builder: (sheet) =>
                                chooser(() => Navigator.pop(sheet)),
                          ),
                        );
                      } else if (controller.isOpen) {
                        controller.close();
                      } else {
                        controller.open();
                      }
                    }

                    if (compact) {
                      return IconButton(
                        key: const Key('overview-quota-choose'),
                        tooltip: l10n.overviewQuotaChoose,
                        onPressed: enabled ? toggle : null,
                        icon: const StrokeIcon(StrokeGlyph.filter, size: 16),
                      );
                    }
                    return TextButton(
                      key: const Key('overview-quota-choose'),
                      onPressed: enabled ? toggle : null,
                      child: Text(l10n.overviewQuotaChoose),
                    );
                  },
                  menuChildren: [
                    SizedBox(
                      width: math.min(
                        320,
                        MediaQuery.sizeOf(context).width - 32,
                      ),
                      height: math.min(
                        52.0 * available.length + 72,
                        MediaQuery.sizeOf(context).height * .5,
                      ),
                      child: chooser(_menu.close),
                    ),
                  ],
                ),
                IconButton(
                  key: const Key('overview-quota-refresh'),
                  tooltip: l10n.refresh,
                  onPressed: refresh,
                  icon: const StrokeIcon(StrokeGlyph.refresh, size: 16),
                ),
                TextButton(
                  onPressed: () => context.go(agentsSettingsRoute),
                  child: Tooltip(
                    message: l10n.overviewQuotaAll,
                    child: Text(
                      compact
                          ? l10n.overviewQuotaAllCompact
                          : l10n.overviewQuotaAll,
                    ),
                  ),
                ),
              ],
            ),
          ],
        ),
        if (preferences.hasError)
          InlineNotice(text: l10n.overviewQuotaSaveFailed),
        ...content,
      ],
    );
  }
}

/// Which providers Overview shows for the server in use.
class _QuotaChooser extends ConsumerStatefulWidget {
  const _QuotaChooser({
    required this.source,
    required this.name,
    required this.available,
    required this.selected,
    required this.onClose,
  });

  /// The server the choice is saved for.
  final String? source;

  /// Its name, where several servers are on screen.
  final String? name;
  final List<String> available;
  final List<String> selected;
  final VoidCallback onClose;

  @override
  ConsumerState<_QuotaChooser> createState() => _QuotaChooserState();
}

class _QuotaChooserState extends ConsumerState<_QuotaChooser> {
  late final List<String> _draft = [...widget.selected];
  bool _saving = false;
  bool _saveFailed = false;

  bool get _current =>
      mounted &&
      RosterSource.of(ref.read(activeBrokerProfileProvider))?.storageKey ==
          widget.source;

  Future<void> _save() async {
    if (!_current) return;
    setState(() => _saving = true);
    try {
      await ref.read(overviewQuotaPreferencesProvider.notifier).save(_draft);
      if (_current) widget.onClose();
    } on Object {
      if (_current) setState(() => _saveFailed = true);
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    ref.listen(activeBrokerProfileProvider, (_, next) {
      if (RosterSource.of(next)?.storageKey != widget.source) widget.onClose();
    });
    final l10n = AppLocalizations.of(context);
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Flexible(
          child: SheetList(
            children: [
              SheetHeading(
                MenuHeading(
                  title: widget.name == null
                      ? l10n.overviewQuotaChoose
                      : l10n.overviewQuotaChooseFor(widget.name!),
                ),
              ),
              if (widget.available.isEmpty)
                Padding(
                  padding: const EdgeInsets.all(12),
                  child: Text(l10n.settingsQuotaUnavailable),
                ),
              for (final id in widget.available)
                SheetAction(
                  MenuAction(
                    key: Key('overview-quota-provider-$id'),
                    label: quotaProviderDisplayName(id),
                    on: _draft.contains(id),
                    onSelected: _saving ? null : () {},
                  ),
                  onTap: () => setState(
                    () => _draft.contains(id)
                        ? _draft.remove(id)
                        : _draft.add(id),
                  ),
                ),
            ],
          ),
        ),
        if (_saveFailed)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 8),
            child: Text(l10n.overviewQuotaSaveFailed),
          ),
        Align(
          alignment: AlignmentDirectional.centerEnd,
          child: Padding(
            padding: const EdgeInsetsDirectional.only(end: 12),
            child: TextButton(
              key: const Key('overview-quota-done'),
              onPressed: _saving ? null : () => unawaited(_save()),
              child: Text(l10n.done),
            ),
          ),
        ),
      ],
    );
  }
}
