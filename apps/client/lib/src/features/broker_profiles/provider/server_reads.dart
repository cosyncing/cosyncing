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
///
/// The previous list stands while the saved profiles reload. An empty list in
/// between would unmount every multi-server surface and drop its state.
final NotifierProvider<SavedServers, List<BrokerProfile>> savedServersProvider =
    NotifierProvider<SavedServers, List<BrokerProfile>>(SavedServers.new);

/// Holds the saved servers, notifying only when one of them changed.
class SavedServers extends Notifier<List<BrokerProfile>> {
  @override
  List<BrokerProfile> build() {
    // Only a workspace with a hydrated, durable profile can compare servers.
    // Transient connections must not start a local database of their own.
    final incarnation = ref.watch(
      activeBrokerProfileProvider.select((profile) => profile?.incarnationId),
    );
    if (incarnation == null || !ref.exists(brokerProfileRepositoryProvider)) {
      return const [];
    }
    final list = ref.watch(brokerProfileListProvider);
    if (list.hasError) return const [];
    return [...?list.valueOrNull]..sort((a, b) {
      final byDate = a.createdAt.compareTo(b.createdAt);
      return byDate == 0 ? a.id.compareTo(b.id) : byDate;
    });
  }

  @override
  bool updateShouldNotify(
    List<BrokerProfile> previous,
    List<BrokerProfile> next,
  ) {
    if (previous.length != next.length) return true;
    for (var i = 0; i < next.length; i++) {
      final a = previous[i];
      final b = next[i];
      if (a.id != b.id ||
          a.incarnationId != b.incarnationId ||
          a.displayName != b.displayName ||
          a.baseUri != b.baseUri ||
          a.credentialKey != b.credentialKey ||
          a.sourceIdentity != b.sourceIdentity) {
        return true;
      }
    }
    return false;
  }
}
