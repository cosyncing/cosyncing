import 'package:broker_client_flutter/broker_client_flutter.dart';
import 'package:cosyncing_client/src/platform/harmonyos/credential_backend_stub.dart'
    if (dart.library.io) 'package:cosyncing_client/src/platform/harmonyos/credential_backend_io.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// One serialized backend for all credential namespaces within the app.
final deviceCredentialBackendProvider = Provider<SecureBrokerCredentialBackend>(
  (ref) => createDeviceCredentialBackend(),
);
