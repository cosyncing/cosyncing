import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/components.dart';
import 'package:cosyncing_client/src/design/state_mark_colors.dart';
import 'package:cosyncing_client/src/features/settings/controller/conversation_display_controller.dart';
import 'package:cosyncing_client/src/features/settings/view/settings_common.dart';
import 'package:cosyncing_client/src/features/settings/view/tool_display_settings_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

/// How a transcript reads: message text size, spacing between turns, line
/// length, and how much tool work shows.
class ConversationDisplaySettings extends ConsumerWidget {
  /// Creates the conversation section.
  const ConversationDisplaySettings({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final prefs =
        ref.watch(conversationDisplayControllerProvider).valueOrNull ??
        const ConversationDisplayPreferences();
    final controller = ref.read(conversationDisplayControllerProvider.notifier);
    return SettingsSection(
      title: l10n.settingsEnhancementConversation,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SettingsRow(
            stackTrailing: true,
            title: Text(l10n.settingsEnhancementMessageText),
            trailing: SettingsSelect<double>(
              key: const Key('conversation-font'),
              value: prefs.fontSize,
              options: [
                for (final size in const [14.0, 15.0, 17.0, 19.0])
                  SettingsSelectOption(
                    value: size,
                    label: l10n.settingsEnhancementFontSize(size.toInt()),
                  ),
              ],
              onChanged: (size) => controller.updatePreferences(fontSize: size),
            ),
          ),
          SettingsRow(
            stackTrailing: true,
            title: Text(l10n.settingsEnhancementMessageSpacing),
            trailing: SettingsSelect<double>(
              key: const Key('conversation-spacing'),
              value: prefs.messageSpacing,
              options: [
                SettingsSelectOption(value: 8, label: l10n.densityCompact),
                SettingsSelectOption(value: 12, label: l10n.densityComfortable),
                SettingsSelectOption(value: 20, label: l10n.densitySpacious),
              ],
              onChanged: (spacing) =>
                  controller.updatePreferences(messageSpacing: spacing),
            ),
          ),
          SettingsSwitchRow(
            tileKey: const Key('conversation-reading-width'),
            title: l10n.settingsEnhancementReadingWidth,
            subtitle: l10n.settingsEnhancementReadingWidthHint,
            value: prefs.readingWidth,
            onChanged: (value) =>
                controller.updatePreferences(readingWidth: value),
          ),
          const ToolDisplaySettingRow(),
        ],
      ),
    );
  }
}

/// The marks for a session's state: what each looks like and its color.
class SessionIndicatorsSettings extends ConsumerWidget {
  /// Creates the indicator choices.
  const SessionIndicatorsSettings({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    final prefs =
        ref.watch(conversationDisplayControllerProvider).valueOrNull ??
        const ConversationDisplayPreferences();
    final marks = prefs.marks;
    Widget row(
      String key,
      String title,
      StatusMarkShape shape,
      StateMarkColor value,
      StateMarkColors Function(StateMarkColor) change,
    ) => SettingsRow(
      stackTrailing: true,
      title: Text(title),
      trailing: SettingsSelect<StateMarkColor>(
        key: Key('state-mark-$key'),
        value: value,
        options: [
          for (final color in StateMarkColor.values)
            SettingsSelectOption(
              value: color,
              label: l10n.settingsStateColor(color.name),
              leading: SizedBox.square(
                dimension: 16,
                child: color == StateMarkColor.none
                    ? null
                    : ExcludeSemantics(
                        child: StatusMark(
                          shape: shape,
                          color: color.resolve(context),
                          label: title,
                        ),
                      ),
              ),
            ),
        ],
        onChanged: (color) => ref
            .read(conversationDisplayControllerProvider.notifier)
            .updatePreferences(marks: change(color)),
      ),
    );
    return SettingsSection(
      title: l10n.settingsEnhancementIndicators,
      description: l10n.settingsEnhancementIndicatorsHint,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          row(
            'working',
            l10n.settingsEnhancementWorking,
            StatusMarkShape.dot,
            marks.working,
            (color) => marks.copyWith(working: color),
          ),
          row(
            'ready',
            l10n.settingsEnhancementReadyReview,
            StatusMarkShape.dot,
            marks.ready,
            (color) => marks.copyWith(ready: color),
          ),
          row(
            'needs-input',
            l10n.settingsEnhancementNeedsInput,
            StatusMarkShape.question,
            marks.needsInput,
            (color) => marks.copyWith(needsInput: color),
          ),
        ],
      ),
    );
  }
}
