import 'package:cosyncing_client/src/features/settings/controller/conversation_display_controller.dart';

/// Display choices for a widget under test that has no local database.
class InMemoryConversationDisplayStore implements ConversationDisplayStore {
  ConversationDisplayPreferences _held = const ConversationDisplayPreferences();

  @override
  Future<ConversationDisplayPreferences> read() async => _held;

  @override
  Future<void> write(ConversationDisplayPreferences preferences) async =>
      _held = preferences;
}
