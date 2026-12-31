import 'package:drift_flutter/drift_flutter.dart';

/// Browsers keep the database where drift puts it; nothing moves.
Future<void> prepareClientStorage() async {}

/// The database's native location; null keeps drift's default.
DriftNativeOptions? clientDatabaseOptions() => null;

/// Browsers save no whole conversations.
DriftNativeOptions? conversationDatabaseOptions() => null;
