import 'package:cosyncing_client/src/features/broker_profiles/model/broker_profile.dart';
import 'package:cosyncing_client/src/features/broker_profiles/provider/broker_profile_providers.dart';
import 'package:cosyncing_client/src/features/connection/provider/connection_providers.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// Release this batch on suspension, even when Flutter stops rendering frames.
/// A watch that survives suspension starts a fresh batch on resume.
bool watchServerReadVisibility(Ref ref) {
  bool visible(AppLifecycleState? state) =>
      state == null ||
      state == AppLifecycleState.resumed ||
      state == AppLifecycleState.inactive;
  final current = visible(WidgetsBinding.instance.lifecycleState);
  final listener = AppLifecycleListener(
    onStateChange: (state) {
      if (visible(state) != current) ref.invalidateSelf();
    },
  );
  ref.onDispose(listener.dispose);
  return current;
}

/// Stable order for comparison, independent of most-recent activation.
final savedServersProvider = Provider<List<BrokerProfile>>((ref) {
  // Only a workspace with a hydrated, durable profile can compare servers.
  // Transient connections must not start a local database of their own.
  final incarnation = ref.watch(
    activeBrokerProfileProvider.select((profile) => profile?.incarnationId),
  );
  if (incarnation == null || !ref.exists(brokerProfileRepositoryProvider)) {
    return const [];
  }
  final list = ref.watch(brokerProfileListProvider);
  if (list.isLoading || list.hasError) return const [];
  return [...list.requireValue]..sort((a, b) {
    final byDate = a.createdAt.compareTo(b.createdAt);
    return byDate == 0 ? a.id.compareTo(b.id) : byDate;
  });
});
