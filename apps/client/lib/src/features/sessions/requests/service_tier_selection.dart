import 'package:broker_contract/broker_contract.dart';

/// Wire value for standard speed. It is not a catalog tier, so no model lists
/// it and every model that lists faster tiers accepts it.
const standardServiceTier = 'default';

/// Whether [option] accepts [tier]. A model with no faster tier takes none.
bool offersServiceTier(ModelOption option, String tier) {
  final tiers = option.serviceTiers ?? const <ServiceTier>[];
  return tiers.isNotEmpty &&
      (tier == standardServiceTier || tiers.any((it) => it.id == tier));
}

/// The speed [option] runs at when the session's speed is [current].
String resolveServiceTier(ModelOption option, String? current) =>
    current != null && offersServiceTier(option, current)
    ? current
    : option.defaultServiceTier ?? standardServiceTier;

/// [model] as a selection that also asks for [tier].
SessionCurrentModel selectionWithServiceTier(
  SessionCurrentModel model,
  String tier,
) => SessionCurrentModel(
  providerID: model.providerID,
  modelID: model.modelID,
  variant: model.variant,
  reasoningEffort: model.reasoningEffort,
  serviceTier: tier,
);
