/// What one tool row says: its kind, its words, and how the call ended.
///
/// Everything here reads canonical broker fields only (the display class, the
/// normalized semantic, the adapter's title, the arguments) and never branches
/// on an agent or a native tool name. The result carries no language: the
/// renderer puts the parts into the reader's words.
///
/// Governing doc: `docs/architecture/client-ui.md`.
library;

import 'package:broker_contract/broker_contract.dart';
import 'package:cosyncing_client/src/features/sessions/transcript/tool_presentation.dart';

/// What a tool call did. Picks the row's icon and its word in a folded line.
enum ToolRowKind {
  /// Ran a command.
  command,

  /// Read a file.
  read,

  /// Changed files.
  edit,

  /// Searched or listed the workspace, or looked something up.
  search,

  /// Searched the web or opened a page.
  web,

  /// Sent a message to another session or agent.
  message,

  /// A script whose work is the calls it makes.
  script,

  /// Any other tool.
  other,
}

/// How a call ended, as far as its row shows it.
enum ToolRowOutcome {
  /// The call has not ended.
  running,

  /// The call failed.
  failed,

  /// The call was stopped.
  interrupted,

  /// The call ended, or its source did not say how.
  done,
}

/// What an edit row did to its files.
enum ToolEditAction {
  /// The files are new.
  created,

  /// The files existed before.
  edited,

  /// The files are gone.
  deleted,

  /// The files moved.
  renamed,
}

/// The parts of one collapsed tool row.
final class ToolRowPresentation {
  /// Creates the parts of a row.
  const ToolRowPresentation({
    required this.kind,
    required this.outcome,
    this.words,
    this.subject,
    this.detail,
    this.detailIsCode = false,
    this.editAction,
    this.editedFiles = 0,
    this.additions,
    this.deletions,
    this.matchCount,
    this.fileCount,
    this.resultCount,
  });

  /// What the call did.
  final ToolRowKind kind;

  /// How it ended.
  final ToolRowOutcome outcome;

  /// The row's title as the agent or its adapter wrote it, ready to show.
  ///
  /// Null when the renderer has to phrase the row from [kind] and [subject].
  final String? words;

  /// What the call acted on: a file name, a query, a site, a tool's name.
  final String? subject;

  /// The gray line under the title: the command, the folder, or the server.
  final String? detail;

  /// Whether [detail] is a command line.
  final bool detailIsCode;

  /// What an edit did, when its change set says so.
  final ToolEditAction? editAction;

  /// How many files an edit changed; zero when unknown.
  final int editedFiles;

  /// Lines added, when the source counted them.
  final int? additions;

  /// Lines removed, when the source counted them.
  final int? deletions;

  /// Matches a search found, when its source counted them.
  final int? matchCount;

  /// Files a search found something in, counted by its source or here.
  final int? fileCount;

  /// Pages a web search found.
  final int? resultCount;
}

const int _rowTextLimit = ToolPresentationBounds.collapsedTitleChars;

/// The kind of the call behind a row.
ToolRowKind resolveToolRowKind({AgentMessage? call, AgentMessage? result}) {
  final displayClass = result?.toolDisplayClass ?? call?.toolDisplayClass;
  if (displayClass == ToolDisplayClass.message) return ToolRowKind.message;
  if (displayClass == ToolDisplayClass.script) return ToolRowKind.script;
  return switch (resolveToolPresentationFamily(call: call, result: result)) {
    // A command its adapter calls a lookup only read or searched. With a file
    // it read that file.
    ToolPresentationFamily.command
        when displayClass == ToolDisplayClass.lookup =>
      _text(result?.raw['path']) == null
          ? ToolRowKind.search
          : ToolRowKind.read,
    // Neither a command line nor a title: a tool that runs something else,
    // such as another agent.
    ToolPresentationFamily.command
        when resolveToolCommandState(call: call, result: result) == null =>
      ToolRowKind.other,
    ToolPresentationFamily.command => ToolRowKind.command,
    ToolPresentationFamily.fileRead => ToolRowKind.read,
    ToolPresentationFamily.search => ToolRowKind.search,
    ToolPresentationFamily.web => ToolRowKind.web,
    ToolPresentationFamily.edit => ToolRowKind.edit,
    // Older history and some agents mark a lookup without saying of what.
    ToolPresentationFamily.generic
        when displayClass == ToolDisplayClass.lookup =>
      _lookupKind(_arguments(call), result),
    ToolPresentationFamily.generic => ToolRowKind.other,
  };
}

/// What a lookup looked up, told by the names of its arguments.
ToolRowKind _lookupKind(Object? arguments, AgentMessage? result) {
  if (_firstArgument(arguments, _linkArguments) != null) return ToolRowKind.web;
  if (_firstArgument(arguments, _queryArguments) != null) {
    return ToolRowKind.search;
  }
  if (_firstArgument(arguments, _pathArguments) != null ||
      _text(result?.raw['path']) != null) {
    return ToolRowKind.read;
  }
  return ToolRowKind.other;
}

/// How the call behind a row ended.
ToolRowOutcome resolveToolRowOutcome({
  AgentMessage? call,
  AgentMessage? result,
}) {
  final state = resolveToolCommandState(call: call, result: result);
  if (state == ToolCommandState.interrupted) return ToolRowOutcome.interrupted;
  final exitCode = result?.raw['exitCode'];
  if (result?.raw['isError'] == true ||
      (exitCode is num && exitCode != 0) ||
      state == ToolCommandState.failed) {
    return ToolRowOutcome.failed;
  }
  if (state == ToolCommandState.running) return ToolRowOutcome.running;
  return ToolRowOutcome.done;
}

/// Resolves what the collapsed row for one call says.
///
/// Bounded work: every branch reads scalars off the decoded envelope and clips
/// them, and none touches a result body.
ToolRowPresentation resolveToolRow({AgentMessage? call, AgentMessage? result}) {
  final kind = resolveToolRowKind(call: call, result: result);
  final outcome = resolveToolRowOutcome(call: call, result: result);
  final toolName =
      _text(result?.raw['toolName']) ?? _text(call?.raw['toolName']);
  final title = _ownTitle(call, result, toolName);
  final semantic = result?.toolSemantic ?? call?.toolSemantic;

  if (semantic?.command case final ToolCommandSemantic command) {
    final line = plainToolCommand(command.command);
    // Agents that say what a command is for say it in this argument.
    final words = title == null || plainToolCommand(title) == line
        ? _firstArgument(_arguments(call), const ['description'])
        : title;
    return ToolRowPresentation(
      kind: kind,
      outcome: outcome,
      words: words ?? _firstLine(line),
      detail: words == null ? null : _firstLine(line),
      detailIsCode: true,
    );
  }
  if (semantic?.fileRead case final ToolFileReadSemantic read) {
    return ToolRowPresentation(
      kind: kind,
      outcome: outcome,
      subject: _clip(toolPathName(read.path)),
      detail: toolPathFolder(read.path),
    );
  }
  if (semantic?.search case final ToolSearchSemantic search) {
    final query = _text(search.query);
    return ToolRowPresentation(
      kind: kind,
      outcome: outcome,
      words: query == null ? title : null,
      subject: query == null ? null : _firstLine(query),
      detail: switch (_text(search.scope)) {
        final String scope => shortToolPath(scope),
        null => null,
      },
      matchCount: search.matchCount,
      fileCount:
          search.fileCount ??
          (search.groups.isEmpty ? null : search.groups.length),
    );
  }
  if (semantic?.web case final ToolWebSemantic web) {
    final query = _text(web.query);
    final url = _text(web.url);
    return ToolRowPresentation(
      kind: kind,
      outcome: outcome,
      // A fetch that also says what it looked for is still a page opened.
      words: query == null && url == null ? title : null,
      subject: url != null
          ? _clip(toolWebDomain(url))
          : query == null
          ? null
          : _firstLine(query),
      detail: url == null ? null : _clip(url),
      resultCount: web.results.isEmpty ? null : web.results.length,
    );
  }

  final arguments = _arguments(call);
  if (title == null &&
      _family(call, result) == ToolPresentationFamily.generic) {
    // Only a lookup of a known kind has a subject without a semantic.
    final row = _lookupRow(kind, outcome, arguments, result);
    if (row != null) return row;
  }
  switch (kind) {
    case ToolRowKind.edit:
      return _editRow(outcome, title, call, result);
    case ToolRowKind.message:
      return ToolRowPresentation(
        kind: kind,
        outcome: outcome,
        words: title ?? _toolWords(toolName),
        detail: _firstArgument(arguments, _messageArguments),
      );
    case ToolRowKind.script:
      final source = arguments is String
          ? arguments
          : _firstArgument(arguments, _scriptArguments);
      return ToolRowPresentation(
        kind: kind,
        outcome: outcome,
        words: title,
        detail: source == null ? null : _firstLine(source),
        detailIsCode: true,
      );
    case ToolRowKind.command:
    case ToolRowKind.read:
    case ToolRowKind.search:
    case ToolRowKind.web:
    case ToolRowKind.other:
      final (server, name) = splitToolName(toolName);
      final argument =
          toolMainArgument(arguments) ??
          switch (_text(result?.raw['path'])) {
            final String path => toolPathName(path),
            null => null,
          };
      final words = title ?? (name == null ? null : _toolWords(name));
      return ToolRowPresentation(
        kind: kind,
        outcome: outcome,
        words: title != null || words == null || argument == null
            ? words ?? argument
            : _clip('$words: $argument'),
        detail:
            server ??
            (title == null || argument == null || title.contains(argument)
                ? null
                : argument),
      );
  }
}

ToolPresentationFamily _family(AgentMessage? call, AgentMessage? result) =>
    resolveToolPresentationFamily(call: call, result: result);

/// The row of a lookup that only its arguments describe.
ToolRowPresentation? _lookupRow(
  ToolRowKind kind,
  ToolRowOutcome outcome,
  Object? arguments,
  AgentMessage? result,
) {
  String? argument(List<String> names) {
    if (arguments is! Map) return null;
    for (final name in names) {
      if (_text(arguments[name]) case final String value) return value;
    }
    return null;
  }

  final path = _text(result?.raw['path']) ?? argument(_pathArguments);
  switch (kind) {
    case ToolRowKind.read when path != null:
      return ToolRowPresentation(
        kind: kind,
        outcome: outcome,
        subject: _clip(toolPathName(path)),
        detail: toolPathFolder(path),
      );
    case ToolRowKind.search:
      final query = argument(_queryArguments);
      return ToolRowPresentation(
        kind: kind,
        outcome: outcome,
        subject: query == null ? null : _firstLine(query),
        detail: path == null ? null : shortToolPath(path),
      );
    case ToolRowKind.web:
      final url = argument(_linkArguments);
      return ToolRowPresentation(
        kind: kind,
        outcome: outcome,
        subject: url == null ? null : _clip(toolWebDomain(url)),
        detail: url == null ? null : _clip(url),
      );
    case _:
      return null;
  }
}

/// The shell and folder every row of a session repeats, taken off [command].
///
/// The shell an agent wraps each command in, a leading `cd`, a leading `set`
/// and leading comments say nothing about this call. The opened row still
/// shows the command as it ran.
String plainToolCommand(String command) {
  var text = unwrapShellCommand(sanitizeControlSequences(command).trim());
  while (true) {
    final lead = _leadIn.matchAsPrefix(text);
    if (lead == null || lead.end >= text.length) return text;
    text = text.substring(lead.end);
  }
}

final RegExp _leadIn = RegExp(
  r'(?:cd\s+(?:"[^"\n]*"|'
  "'[^'\\n]*'"
  r'|[^\s;&|]+)|set\s+[-+][A-Za-z]+(?:\s+pipefail)?|#[^\n]*)'
  r'[ \t]*(?:&&|;|\n)\s*',
);

/// The last segment of a path.
String toolPathName(String path) {
  final parts = path.split(_slash).where((part) => part.isNotEmpty);
  return parts.isEmpty ? path : parts.last;
}

/// The folder a file is in, short enough for one line, or null at the root.
String? toolPathFolder(String path) {
  final end = path.replaceAll(RegExp(r'[/\\]+$'), '').lastIndexOf(_slash);
  return end <= 0 ? null : shortToolPath(path.substring(0, end));
}

/// [path] with only its last segments, since those tell two paths apart and a
/// clipped line keeps the first ones.
String shortToolPath(String path) {
  final parts = path.split(_slash).where((part) => part.isNotEmpty).toList();
  if (parts.length <= _pathSegments) return _clip(path);
  return _clip('…/${parts.sublist(parts.length - _pathSegments).join('/')}');
}

const int _pathSegments = 4;
final RegExp _slash = RegExp(r'[/\\]');

/// Splits a namespaced tool name into its server and its own name.
///
/// Purely lexical: `mcp__server__tool`, `server__tool` and `server.tool` are
/// the shapes machine names share. A name with a space or a slash was written
/// for people and is left whole.
(String?, String?) splitToolName(String? toolName) {
  if (toolName == null) return (null, null);
  if (toolName.contains(' ') || toolName.contains('/')) {
    return (null, toolName);
  }
  final parts = toolName
      .split(RegExp(r'__|\.'))
      .where((part) => part.isNotEmpty)
      .toList();
  if (parts.length < 2) return (null, toolName);
  final server = parts[parts.length - 2];
  return (
    server == 'mcp' ? null : server.replaceAll('_', ' '),
    parts.last,
  );
}

/// The one argument that says what a call was about, or null.
///
/// The agent's own description first, then the names tools share for a query,
/// a link or a file, then the first short text of any other name. A field
/// that may hold a secret never counts.
String? toolMainArgument(Object? arguments) {
  if (arguments is String) return _firstLine(arguments);
  if (arguments is! Map) return null;
  final named = _firstArgument(arguments, _mainArguments);
  if (named != null) return named;
  for (final MapEntry(:key, :value) in arguments.entries.take(16)) {
    if (value is! String || isRedactedToolField('$key')) continue;
    if (_text(value) case final String text) return _firstLine(text);
  }
  return null;
}

const List<String> _mainArguments = [
  'description',
  ..._queryArguments,
  'question',
  'subject',
  'title',
  'name',
  ..._linkArguments,
  ..._pathArguments,
];

const List<String> _queryArguments = ['query', 'q', 'search', 'pattern'];

const List<String> _linkArguments = ['url', 'uri'];

const List<String> _pathArguments = [
  'file_path',
  'filePath',
  'path',
  'filename',
];

const List<String> _messageArguments = [
  'summary',
  'message',
  'content',
  'text',
  'body',
  'prompt',
];

const List<String> _scriptArguments = ['code', 'script', 'source', 'input'];

String? _firstArgument(Object? arguments, List<String> names) {
  if (arguments is! Map) return null;
  for (final name in names) {
    if (_text(arguments[name]) case final String value) {
      return _pathArguments.contains(name)
          ? _clip(toolPathName(value))
          : _firstLine(value);
    }
  }
  return null;
}

/// The files one edit changed, in the order its source lists them.
Set<String> toolEditedPaths({AgentMessage? call, AgentMessage? result}) {
  final paths = <String>{};
  if (result?.raw['fileChanges'] case final List<Object?> changes) {
    for (final change in changes.take(_editedFileLimit)) {
      if (change is! Map) continue;
      if (_text(change['path']) case final String path) paths.add(path);
    }
  }
  if (paths.isNotEmpty) return paths;
  if (_text(result?.raw['path']) case final String path) return {path};
  final arguments = _arguments(call);
  if (arguments is! Map) return paths;
  for (final name in _pathArguments) {
    if (_text(arguments[name]) case final String path) return {path};
  }
  return paths;
}

const int _editedFileLimit = 200;

ToolRowPresentation _editRow(
  ToolRowOutcome outcome,
  String? title,
  AgentMessage? call,
  AgentMessage? result,
) {
  final paths = toolEditedPaths(call: call, result: result);
  final only = paths.length == 1 ? paths.first : null;
  final actions = <ToolEditAction>{
    if (result?.raw['fileChanges'] case final List<Object?> changes)
      for (final change
          in changes.take(_editedFileLimit).whereType<Map<Object?, Object?>>())
        switch (change['operation']) {
          'create' => ToolEditAction.created,
          'delete' => ToolEditAction.deleted,
          'rename' => ToolEditAction.renamed,
          _ => ToolEditAction.edited,
        },
  };
  final additions = result?.raw['additions'];
  final deletions = result?.raw['deletions'];
  return ToolRowPresentation(
    kind: ToolRowKind.edit,
    outcome: outcome,
    words: paths.isEmpty
        ? title ??
              _toolWords(
                _text(result?.raw['toolName']) ?? _text(call?.raw['toolName']),
              )
        : null,
    subject: only == null ? null : _clip(toolPathName(only)),
    detail: only == null ? null : toolPathFolder(only),
    editAction: actions.length == 1 ? actions.first : ToolEditAction.edited,
    editedFiles: paths.length,
    additions: additions is num ? additions.toInt() : null,
    deletions: deletions is num ? deletions.toInt() : null,
  );
}

/// The title an adapter wrote for people, or null when it only repeats the
/// tool's machine name.
String? _ownTitle(AgentMessage? call, AgentMessage? result, String? toolName) {
  for (final message in [result, call]) {
    final title = _text(message?.raw['title']);
    if (title != null && title != toolName) return _clip(_oneLine(title));
  }
  return null;
}

/// The arguments of a call, whichever canonical field holds them.
Object? _arguments(AgentMessage? call) =>
    call?.raw['args'] ?? call?.raw['arguments'] ?? call?.raw['input'];

/// A machine name as words: `search_issues` and `SearchIssues` both read
/// "Search issues".
String? _toolWords(String? name) {
  final own = splitToolName(name).$2;
  if (own == null || own.contains(' ') || own.contains('/')) return own;
  final words = own
      .replaceAllMapped(
        RegExp('([a-z0-9])([A-Z])'),
        (match) => '${match[1]} ${match[2]}',
      )
      .split(RegExp(r'[\s_-]+'))
      .where((word) => word.isNotEmpty)
      .toList();
  if (words.isEmpty) return own;
  return [
    words.first[0].toUpperCase() + words.first.substring(1),
    for (final word in words.skip(1))
      word == word.toUpperCase() ? word : word.toLowerCase(),
  ].join(' ');
}

/// The words for a payload field's name.
String toolFieldWords(String name) =>
    name.startsWith('[') ? name : _toolWords(name) ?? name;

String? _text(Object? value) {
  if (value is! String) return null;
  final trimmed = value.trim();
  return trimmed.isEmpty ? null : trimmed;
}

/// The first line with something on it, marked when more follow.
String _firstLine(String value) {
  final head = value.length > 2000 ? value.substring(0, 2000) : value;
  final lines = sanitizeControlSequences(
    head,
  ).split('\n').map((line) => line.trim()).where((line) => line.isNotEmpty);
  if (lines.isEmpty) return '';
  final first = _clip(lines.first);
  return lines.length > 1 && !first.endsWith('…') ? '$first …' : first;
}

String _oneLine(String value) =>
    sanitizeControlSequences(value).replaceAll(RegExp(r'\s+'), ' ').trim();

String _clip(String value) => value.length <= _rowTextLimit
    ? value
    : '${value.substring(0, _rowTextLimit - 1).trimRight()}…';
