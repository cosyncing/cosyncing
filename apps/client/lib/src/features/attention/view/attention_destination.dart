import 'package:cosyncing_client/src/app/router/app_routes.dart';
import 'package:cosyncing_client/src/app/router/session_routes.dart';

/// Where opening an attention event leads, or null when it has no page of its
/// own (a paired device, a kind this client does not know).
///
/// The inbox, the in-app banner and a tapped notification all resolve through
/// here, so one event opens one place.
String? attentionDestination({
  required String? actionKind,
  required String? tool,
  required String? sessionId,
}) => switch (actionKind) {
  'open-session' when tool != null && sessionId != null =>
    sessionDetailLocation(tool: tool, sessionId: sessionId),
  'open-runtime-settings' || 'open-quota-settings' => agentsSettingsRoute,
  'open-usage-report' => usageReportRoute,
  'open-broker-health' => brokerDevicesSettingsRoute,
  _ => null,
};
