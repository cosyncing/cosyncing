import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/broker_profiles/provider/broker_profile_providers.dart';
import 'package:cosyncing_client/src/local/app_database.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

const List<StrokeGlyph> _icons = [
  StrokeGlyph.laptop,
  StrokeGlyph.monitor,
  StrokeGlyph.server,
  StrokeGlyph.cloud,
  StrokeGlyph.home,
  StrokeGlyph.office,
  StrokeGlyph.globe,
  StrokeGlyph.raspberry,
  StrokeGlyph.terminal,
  StrokeGlyph.chip,
  StrokeGlyph.rocket,
  StrokeGlyph.star,
  StrokeGlyph.tower,
  StrokeGlyph.gpu,
  StrokeGlyph.router,
  StrokeGlyph.board,
];

// An address is a route, not a display preference owner.
String _key(BrokerProfile profile) =>
    'workspace.serverIcon.v1:${Uri.encodeComponent(profile.id)}@'
    '${Uri.encodeComponent(profile.incarnationId ?? '')}';

final AutoDisposeStreamProviderFamily<StrokeGlyph, String> _iconProvider =
    StreamProvider.autoDispose.family<StrokeGlyph, String>(
      (ref, key) {
        if (!ref.exists(appDatabaseProvider)) {
          return Stream.value(StrokeGlyph.monitor);
        }
        final db = ref.watch(appDatabaseProvider);
        final query = db.select(db.appSettingRows)
          ..where((t) => t.key.equals(key));
        return query.watchSingleOrNull().map(
          (row) =>
              _icons.where((g) => g.name == row?.value).firstOrNull ??
              StrokeGlyph.monitor,
        );
      },
    );

/// A saved server's local mark. Always pair it with the server name.
class ServerIcon extends ConsumerWidget {
  /// Creates a mark with a monitor fallback while the preference loads.
  const ServerIcon(this.profile, {this.color, this.size = 18, super.key});

  /// Profile whose saved incarnation owns the preference.
  final BrokerProfile? profile;

  /// Optional tint, independent of the icon preference.
  final Color? color;

  /// Glyph edge length.
  final double size;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final server = profile;
    final icon = server == null || server.incarnationId == null
        ? null
        : ref.watch(_iconProvider(_key(server))).valueOrNull;
    return StrokeIcon(icon ?? StrokeGlyph.monitor, size: size, color: color);
  }
}

/// Edits local display preferences without activating any of the servers.
Future<void> showServerIcons(BuildContext context, BrokerProfile? initial) =>
    showDialog<void>(
      context: context,
      builder: (_) => _IconPicker(initial: initial),
    );

class _IconPicker extends ConsumerStatefulWidget {
  const _IconPicker({required this.initial});
  final BrokerProfile? initial;

  @override
  ConsumerState<_IconPicker> createState() => _IconPickerState();
}

class _IconPickerState extends ConsumerState<_IconPicker> {
  late String? _selected = widget.initial == null
      ? null
      : _key(widget.initial!);
  bool _failed = false;

  Future<void> _apply(BrokerProfile profile, StrokeGlyph icon) async {
    final db = ref.read(appDatabaseProvider);
    try {
      await ref.read(brokerProfileMutationGateProvider).runForProfile(
        profile,
        (current) async {
          final key = _key(current);
          if (icon == StrokeGlyph.monitor) {
            await (db.delete(
              db.appSettingRows,
            )..where((t) => t.key.equals(key))).go();
          } else {
            await db
                .into(db.appSettingRows)
                .insertOnConflictUpdate(
                  AppSettingRowsCompanion.insert(
                    key: key,
                    value: icon.name,
                    updatedAt: DateTime.now(),
                  ),
                );
          }
        },
      );
      if (mounted && _failed) setState(() => _failed = false);
    } on Object {
      if (mounted) setState(() => _failed = true);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final tokens = context.tokens;
    final profiles =
        ref.watch(brokerProfileListProvider).valueOrNull ??
        const <BrokerProfile>[];
    final current =
        profiles.where((p) => _key(p) == _selected).firstOrNull ??
        profiles.firstOrNull;
    final picked = current == null
        ? null
        : ref.watch(_iconProvider(_key(current))).valueOrNull ??
              StrokeGlyph.monitor;
    return Dialog(
      insetPadding: const EdgeInsets.all(12),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 420),
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisSize: MainAxisSize.min,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      l.serverIcons,
                      style: Theme.of(context).textTheme.titleMedium,
                    ),
                  ),
                  IconButton(
                    tooltip: l.close,
                    onPressed: () => Navigator.pop(context),
                    icon: const Icon(Icons.close, size: 20),
                  ),
                ],
              ),
              for (final profile in profiles)
                ListTile(
                  key: Key('server-icon-profile-${profile.id}'),
                  dense: true,
                  contentPadding: const EdgeInsets.symmetric(horizontal: 8),
                  minLeadingWidth: 24,
                  leading: ServerIcon(profile),
                  title: Text(
                    profile.displayName,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                  selected: current == profile,
                  trailing: current == profile
                      ? const Icon(Icons.check, size: 16)
                      : null,
                  onTap: () => setState(() => _selected = _key(profile)),
                ),
              const Divider(height: 24),
              if (current != null) ...[
                LayoutBuilder(
                  builder: (context, constraints) => Wrap(
                    spacing: 4,
                    runSpacing: 4,
                    children: [
                      for (final icon in _icons)
                        SizedBox(
                          width: (constraints.maxWidth - 12) / 4,
                          child: Semantics(
                            selected: picked == icon,
                            button: true,
                            child: Material(
                              color: picked == icon
                                  ? tokens.accentSurface
                                  : tokens.surface,
                              borderRadius: BorderRadius.circular(
                                tokens.radiusMd,
                              ),
                              child: InkWell(
                                key: Key('server-icon-${icon.name}'),
                                borderRadius: BorderRadius.circular(
                                  tokens.radiusMd,
                                ),
                                onTap: () => _apply(current, icon),
                                child: ConstrainedBox(
                                  constraints: const BoxConstraints(
                                    minHeight: 64,
                                  ),
                                  child: Stack(
                                    alignment: Alignment.center,
                                    children: [
                                      Padding(
                                        padding: const EdgeInsets.symmetric(
                                          vertical: 8,
                                        ),
                                        child: Column(
                                          mainAxisSize: MainAxisSize.min,
                                          children: [
                                            StrokeIcon(
                                              icon,
                                              size: 24,
                                              color: tokens.textPrimary,
                                            ),
                                            const SizedBox(height: 4),
                                            Text(
                                              l.serverIconLabel(icon.name),
                                              textAlign: TextAlign.center,
                                              style: Theme.of(
                                                context,
                                              ).textTheme.labelSmall,
                                            ),
                                          ],
                                        ),
                                      ),
                                      if (picked == icon)
                                        Positioned(
                                          top: 4,
                                          right: 4,
                                          child: Icon(
                                            Icons.check,
                                            size: 14,
                                            color: tokens.accentInk,
                                          ),
                                        ),
                                    ],
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
                if (_failed)
                  Text(
                    l.brokerProfileSaveFailed,
                    style: TextStyle(color: tokens.statusError),
                  ),
                Align(
                  alignment: Alignment.centerRight,
                  child: TextButton(
                    onPressed: () => _apply(current, StrokeGlyph.monitor),
                    child: Text(l.serverIconDefault),
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
