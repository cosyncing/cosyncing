import 'package:broker_client_flutter/broker_client_flutter.dart';

/// Web keeps its existing credential provider.
SecureBrokerCredentialBackend createDeviceCredentialBackend() =>
    FlutterSecureStorageBrokerCredentialBackend();
