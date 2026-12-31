import 'dart:async';
import 'dart:math' as math;

import 'package:cosyncing_client/l10n/app_localizations.dart';
import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/features/sessions/archive/conversation_archive.dart';
import 'package:cosyncing_client/src/features/sessions/detail/session_detail_state.dart';
import 'package:cosyncing_client/src/features/sessions/list/open_sessions_controller.dart';
import 'package:cosyncing_client/src/features/sessions/list/relative_time.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_harness_logo.dart';
import 'package:cosyncing_client/src/features/sessions/list/session_ref.dart';
import 'package:cosyncing_client/src/features/sessions/renderers/matched_text.dart';
import 'package:cosyncing_client/src/features/sessions/workspace/session_navigation.dart';
import 'package:cosyncing_client/src/platform/clock/app_clock.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

const int _matchesAtFirst = 3;
const int _longestQuery = 256;

/// A message chosen in the search, until its conversation shows it. Going
/// anywhere else meanwhile, which counts `navigation` up, gives it up.
typedef SavedMessageRequest = ({
  String scope,
  SessionDetailKey session,
  String messageKey,
  int navigation,
});

/// The message the conversation being opened should show.
final savedMessageRequestProvider = StateProvider<SavedMessageRequest?>(
  (_) => null,
);

/// Opens [found] with [open] and leads it to the message [messageKey].
void openSavedMatch(
  WidgetRef ref,
  SavedMatches found,
  String messageKey,
  ValueChanged<SessionRef> open,
) {
  final tabs = ref.read(openSessionsControllerProvider.notifier);
  final request = ref.read(savedMessageRequestProvider.notifier);
  open(
    SessionRef.cachedIdentity(
      tool: found.session.tool,
      id: found.session.sessionId,
      title: found.title,
    ),
  );
  // A file or another view of this conversation makes way for the chat.
  ref.read(sessionNavigationProvider(found.session)).detail?.back();
  request.state = (
    scope: found.scope,
    session: found.session,
    messageKey: messageKey,
    navigation: tabs.navigationRevision,
  );
}

final AutoDisposeStreamProviderFamily<
  SavedSearch,
  ({String text, String scopes})
>
_search = StreamProvider.autoDispose
    .family<SavedSearch, ({String text, String scopes})>((ref, query) async* {
      final archive = ref.watch(conversationArchiveProvider);
      if (archive == null) return;
      // The reader may still be typing.
      final typed = Completer<void>();
      final pause = Timer(const Duration(milliseconds: 300), typed.complete);
      ref.onDispose(pause.cancel);
      await typed.future;
      yield* archive.search(query.text, query.scopes.split('\n').toSet());
    });

/// What a search of the session list finds in the conversations saved whole on
/// this device. Empty where nothing can be saved, and while [query] is short.
class SavedConversationMatches extends ConsumerStatefulWidget {
  /// Creates the section for the servers [scopes].
  const SavedConversationMatches({
    required this.query,
    required this.scopes,
    required this.onOpen,
    this.serverName,
    super.key,
  });

  /// What the reader typed.
  final String query;

  /// Storage keys of the servers to look through.
  final Set<String> scopes;

  /// Opens a conversation at one of its messages.
  final void Function(SavedMatches found, String messageKey) onOpen;

  /// Names the server of a storage key, where several are searched.
  final String Function(String scope)? serverName;

  @override
  ConsumerState<SavedConversationMatches> createState() =>
      _SavedConversationMatchesState();
}

class _SavedConversationMatchesState
    extends ConsumerState<SavedConversationMatches> {
  final _expanded = <(String, SessionDetailKey)>{};

  @override
  void didUpdateWidget(SavedConversationMatches oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.query != widget.query) _expanded.clear();
  }

  @override
  Widget build(BuildContext context) {
    final trimmed = widget.query.trim();
    final text = String.fromCharCodes(trimmed.runes.take(_longestQuery));
    // One letter is in every conversation; one Chinese character is a word.
    final short = text.length < 2 && !text.runes.any((rune) => rune > 0x2e80);
    if (short ||
        widget.scopes.isEmpty ||
        ref.watch(conversationArchiveProvider) == null) {
      return const SizedBox.shrink();
    }
    final answer = ref.watch(
      _search((
        text: text,
        scopes: (widget.scopes.toList()..sort()).join('\n'),
      )),
    );
    final l10n = AppLocalizations.of(context);
    final tokens = context.tokens;
    final theme = Theme.of(context).textTheme;
    final note = theme.bodySmall?.copyWith(color: tokens.textSecondary);
    final result = answer.valueOrNull;
    final done = answer.hasError || (result?.done ?? false);
    final found = result?.found ?? const <SavedMatches>[];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(4, 16, 4, 4),
          child: Text(
            l10n.savedSearchTitle,
            key: const Key('saved-search-title'),
            style: theme.labelSmall?.copyWith(color: tokens.textSecondary),
          ),
        ),
        for (final conversation in found)
          _conversation(context, conversation, text),
        Padding(
          padding: const EdgeInsets.fromLTRB(4, 8, 4, 16),
          child: !done
              ? Text(
                  l10n.savedSearchSearching,
                  key: const Key('saved-search-searching'),
                  style: note,
                )
              : Text(
                  [
                    if (answer.hasError)
                      l10n.savedSearchFailed
                    else ...[
                      if (found.isEmpty && result!.searched > 0)
                        l10n.sessionFindNone,
                      if (found.length == maxSavedSearchConversations)
                        l10n.savedSearchLimited(found.length)
                      else
                        l10n.savedSearchSearched(result!.searched),
                    ],
                  ].join(' '),
                  key: const Key('saved-search-note'),
                  style: note,
                ),
        ),
      ],
    );
  }

  Widget _conversation(BuildContext context, SavedMatches found, String text) {
    final l10n = AppLocalizations.of(context);
    final tokens = context.tokens;
    final theme = Theme.of(context).textTheme;
    final id = (found.scope, found.session);
    final all = found.matches.length;
    final shown = _expanded.contains(id) ? all : math.min(all, _matchesAtFirst);
    final server = widget.serverName?.call(found.scope);
    final secondary = theme.bodySmall?.copyWith(color: tokens.textSecondary);
    return Column(
      key: ValueKey(id),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(4, 8, 4, 2),
          child: Row(
            children: [
              SessionHarnessLogo(tool: found.session.tool, size: 16),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  found.title.trim().isEmpty
                      ? l10n.savedSearchUntitled
                      : found.title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: theme.bodyMedium?.copyWith(color: tokens.textPrimary),
                ),
              ),
              if (server != null) ...[
                const SizedBox(width: 8),
                ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 96),
                  child: Text(
                    server,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: secondary,
                  ),
                ),
              ],
              const SizedBox(width: 8),
              Text(
                found.count.toString(),
                semanticsLabel: l10n.savedSearchMatches(found.count),
                style: secondary,
              ),
            ],
          ),
        ),
        for (final match in found.matches.take(shown))
          InkWell(
            key: Key('saved-match-${match.messageKey}'),
            onTap: () => widget.onOpen(found, match.messageKey),
            borderRadius: BorderRadius.circular(tokens.radiusMd),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(28, 6, 4, 6),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Expanded(
                    child: Text.rich(
                      _excerpt(context, match, text),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: secondary,
                    ),
                  ),
                  if (match.at case final at?) ...[
                    const SizedBox(width: 8),
                    Text(
                      relativeTimeLabel(
                        context,
                        l10n,
                        at,
                        now: ref.read(appClockProvider)(),
                      ),
                      style: theme.labelSmall?.copyWith(
                        color: tokens.textTertiary,
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
        if (all > shown)
          Align(
            alignment: AlignmentDirectional.centerStart,
            child: Padding(
              padding: const EdgeInsets.only(left: 16),
              child: TextButton(
                onPressed: () => setState(() => _expanded.add(id)),
                child: Text(l10n.serverShowMore(all - shown)),
              ),
            ),
          ),
      ],
    );
  }

  /// One line of the message around its first match.
  TextSpan _excerpt(BuildContext context, SavedMatch match, String text) {
    final line = match.excerpt.replaceAll(RegExp(r'\s+'), ' ');
    final place = RegExp(
      RegExp.escape(text).replaceAll(RegExp(r'\s+'), r'\s+'),
      caseSensitive: false,
      unicode: true,
    ).firstMatch(line);
    return TextSpan(
      children: [
        if (match.mine)
          TextSpan(
            text: '${AppLocalizations.of(context).sessionFindYou}: ',
            style: TextStyle(color: context.tokens.textTertiary),
          ),
        if (place == null)
          TextSpan(text: line)
        else
          matchedText(
            context,
            line,
            TextRange(start: place.start, end: place.end),
          ),
      ],
    );
  }
}
