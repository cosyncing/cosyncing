import 'dart:typed_data';

import 'package:cosyncing_client/src/design/app_tokens.dart';
import 'package:cosyncing_client/src/features/sessions/artifacts/html_document_storage.dart';
import 'package:flutter/widgets.dart';

/// Bytes handed to a renderer.
///
/// Sealed from the start even though only [TextFileContent] is ever produced
/// today: `decodeSessionFileReadText` UTF-8-decodes with `allowMalformed`, so a
/// binary file currently arrives as mojibake. The first binary renderer needs
/// [BinaryFileContent] to exist, and retrofitting a sealed type through every
/// renderer later is the expensive version of this.
sealed class FileContent {
  const FileContent();
}

/// Decoded text.
final class TextFileContent extends FileContent {
  /// Wraps decoded [text].
  const TextFileContent(this.text);

  /// The file's decoded contents, possibly a bounded prefix.
  final String text;
}

/// Undecoded bytes. No built-in renderer produces this yet.
final class BinaryFileContent extends FileContent {
  /// Wraps raw [bytes].
  const BinaryFileContent(this.bytes);

  /// The file's raw contents, possibly a bounded prefix.
  final Uint8List bytes;
}

/// Which face of a file is showing.
enum FileViewMode {
  /// The bytes as they are, monospace.
  source,

  /// The renderer's presentation of them.
  rendered,
}

/// What a reader had done to one file pane: which face, and how far down.
///
/// Lives beside [FileViewMode] rather than beside the memory that holds it,
/// so the viewer never has to depend on the workspace that hosts it.
typedef FilePaneView = ({FileViewMode mode, double offset});

/// What the host is willing to let a renderer ask for.
///
/// A renderer never acts: it asks, through the callbacks on
/// [FileRenderRequest], and the host executes under the host's own policy. The
/// grant is what makes that reviewable for a built-in and enforceable for a
/// plugin later.
enum FileRenderCapability {
  /// May ask the host to open another workspace path.
  openPath,

  /// May ask the host to put text on the clipboard.
  copy,

  /// May ask the host to hand a URL to the platform browser.
  externalLink,

  /// May render a self-contained script document in an opaque-origin sandbox.
  interactiveFrame,
}

/// Where a renderer came from.
sealed class RendererSource {
  const RendererSource();
}

/// Shipped with the app.
final class BuiltInRendererSource extends RendererSource {
  /// The only instance needed.
  const BuiltInRendererSource();
}

/// Installed by the user.
final class PluginRendererSource extends RendererSource {
  /// Names the plugin that supplied the renderer.
  const PluginRendererSource({required this.id, required this.version});

  /// Plugin identifier.
  final String id;

  /// Plugin version.
  final String version;
}

/// Everything a renderer is given.
///
/// Deliberately closed over values rather than context: a renderer may not read
/// providers, hold a `BrokerClient`, touch the network or reach `Navigator`.
/// Theme arrives as resolved tokens for the same reason — an out-of-process
/// renderer cannot read an `InheritedWidget`.
final class FileRenderRequest {
  /// Builds one request.
  const FileRenderRequest({
    required this.path,
    required this.displayName,
    required this.mimeType,
    required this.languageId,
    required this.size,
    required this.limit,
    required this.truncated,
    required this.content,
    required this.lines,
    required this.mode,
    required this.tokens,
    required this.locale,
    required this.granted,
    required this.surface,
    this.prepared,
    this.anchorLine,
    this.anchorColumn,
    this.onOpenPath,
    this.onCopy,
    this.onExternalLink,
    this.onRenderFailed,
    this.documentStorage,
  });

  /// What an interactive document sees as its `localStorage`. Null keeps that
  /// storage for the document's own lifetime only.
  final HtmlDocumentStorage? documentStorage;

  /// Reports an unavailable rendered preview so the host can show source.
  final void Function({bool Function()? isCurrent})? onRenderFailed;

  /// Workspace-relative path.
  final String path;

  /// Basename for labels.
  final String displayName;

  /// Broker-sniffed MIME. A hint, never an authority — the broker guesses from
  /// the extension and guesses `application/octet-stream` for most source.
  final String? mimeType;

  /// Host-resolved highlighter language id, when the extension maps to one.
  final String? languageId;

  /// Full file size in bytes.
  final int size;

  /// The broker's read cap in bytes.
  final int limit;

  /// Whether [content] is a prefix rather than the whole file.
  final bool truncated;

  /// The bytes.
  final FileContent content;

  /// [content]'s lines, split once by the host.
  ///
  /// Split here rather than in each renderer because a 1 MB file would
  /// otherwise be re-split on every rebuild that flips the wrap toggle. Empty
  /// for binary content.
  final List<String> lines;

  /// Which face to render.
  final FileViewMode mode;

  /// Resolved design tokens.
  final AppTokens tokens;

  /// The viewer's locale.
  final Locale locale;

  /// What this renderer may ask the host to do.
  final Set<FileRenderCapability> granted;

  /// The host's line-body machinery, for renderers that show lines.
  final FileSourceSurface surface;

  /// Whatever this renderer's preparer returned for this file.
  final Object? prepared;

  /// 1-based line the mention carried, when it carried one.
  final int? anchorLine;

  /// 1-based column inside [anchorLine], when one was carried.
  final int? anchorColumn;

  /// Asks the host to open another workspace path.
  final void Function(String path, {int? line})? onOpenPath;

  /// Asks the host to put text on the clipboard.
  final void Function(String text)? onCopy;

  /// Asks the host to hand a URL to the platform browser.
  final void Function(Uri url)? onExternalLink;
}

/// The host's line-body machinery.
///
/// The pinned gutter, the single horizontal axis, the wrap toggle, the anchor
/// reveal and scroll restore are host guarantees, not per-renderer choices —
/// five behaviours that must not differ between renderers, and that a renderer
/// laying out its own lines would have to reimplement correctly five times. So
/// a renderer that shows lines composes `FileSourceBody` with this handle
/// instead, and supplies only how one line is styled.
final class FileSourceSurface {
  /// Captures the host's controllers and per-view state.
  const FileSourceSurface({
    required this.vertical,
    required this.gutter,
    required this.horizontal,
    required this.wrap,
    this.path = '',
    this.matches = const FileMatches.none(),
  });

  /// Drives the code body, the anchor reveal and scroll restore.
  final ScrollController vertical;

  /// Follows [vertical]; never scrolls horizontally.
  final ScrollController gutter;

  /// One axis for the whole body, so columns stay aligned.
  final ScrollController horizontal;

  /// Whether the source view is wrapping.
  final bool wrap;

  /// The file's path, which a quote of its lines names.
  final String path;

  /// What a search in the file found.
  final FileMatches matches;
}

/// A place in a file's lines, in code units.
typedef FileMatch = ({int line, int start, int end});

/// What a search found, with the one the reader is at.
final class FileMatches {
  /// Creates the result of one search.
  FileMatches(this.all, {this.at = 0});

  /// No search.
  const FileMatches.none() : all = const [], at = 0;

  /// Searches [lines] for [text], whatever its case. It stops at [most].
  factory FileMatches.of(List<String> lines, String text) {
    if (text.isEmpty) return const FileMatches.none();
    final pattern = RegExp(
      RegExp.escape(text),
      caseSensitive: false,
      unicode: true,
    );
    return FileMatches(
      [
        for (final (line, words) in lines.indexed)
          for (final match in pattern.allMatches(words))
            (line: line, start: match.start, end: match.end),
      ].take(most).toList(growable: false),
    );
  }

  /// Enough to step through, and to say that there are many.
  static const int most = 9999;

  /// Every place, in the file's order.
  final List<FileMatch> all;

  /// Index in [all] of the one the reader is at.
  final int at;

  /// The one the reader is at.
  FileMatch? get current => all.isEmpty ? null : all[at];

  /// The places in one [line].
  Iterable<FileMatch> inLine(int line) {
    // The first at or after the line, by halves: every row on screen asks.
    var low = 0;
    var high = all.length;
    while (low < high) {
      final middle = (low + high) >> 1;
      if (all[middle].line < line) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return all.skip(low).takeWhile((match) => match.line == line);
  }
}

/// A host notice a renderer's preparation established.
///
/// The renderer reports the condition; the host owns the copy, the l10n and
/// the placement. Notices sit above the renderer and are never renderer-drawn,
/// which is what keeps them trustworthy — the same discipline the transcript's
/// anti-phishing strip keeps.
enum FileRenderNotice {
  /// Highlighting was declined, and the text is nonetheless complete.
  highlightingOff,

  /// This platform has no embeddable browser view, so there is only source.
  ///
  /// Carries the host's hand-off with it — an explicit, labelled "Open in
  /// browser" rather than a dead end.
  htmlSourceOnly,
}

/// Per-file work a renderer wants done once rather than on every rebuild.
final class FileRenderPreparation {
  /// Reports [state] to hand back on each build, and any [notice] it found.
  const FileRenderPreparation({this.state, this.notice});

  /// Opaque to the host; handed back on [FileRenderRequest.prepared].
  final Object? state;

  /// A condition the host should announce above the body.
  final FileRenderNotice? notice;
}

/// Prepares per-file state, once, when the file or the mode changes.
typedef FileRendererPreparer =
    FileRenderPreparation Function(FileRenderRequest request);

/// Builds the body for one file.
typedef FileRendererBuilder =
    Widget Function(BuildContext context, FileRenderRequest request);

/// One entry in the renderer registry.
final class FileRendererDescriptor {
  /// Declares a renderer.
  const FileRendererDescriptor({
    required this.id,
    required this.source,
    required this.build,
    this.extensions = const {},
    this.mimeTypes = const {},
    this.basenames = const {},
    this.modes = const {FileViewMode.source},
    this.defaultMode = FileViewMode.source,
    this.granted = const {},
    this.prepare,
    this.wrapsRendered = false,
  });

  /// Stable identifier, shown in the header as the renderer name.
  final String id;

  /// Built-in or plugin — the tiebreak, and what the host is willing to grant.
  final RendererSource source;

  /// Builds the body.
  final FileRendererBuilder build;

  /// Lowercase extensions without the dot, longest match wins.
  final Set<String> extensions;

  /// Exact MIME types, consulted only when the broker did not guess
  /// `application/octet-stream`.
  final Set<String> mimeTypes;

  /// Exact lowercase basenames, for extensionless files.
  final Set<String> basenames;

  /// The faces this renderer offers. One entry means no toggle is shown.
  final Set<FileViewMode> modes;

  /// The face shown first.
  final FileViewMode defaultMode;

  /// Capabilities this renderer is granted.
  final Set<FileRenderCapability> granted;

  /// Per-file work done once, when the file or the mode changes.
  final FileRendererPreparer? prepare;

  /// Whether the rendered face is lines of text, and so may wrap too.
  final bool wrapsRendered;
}

/// Resolves the highlighter language id for [path], or null when the name maps
/// to no reader.
///
/// The longest known extension wins, as it does for the renderer. Kept as an
/// explicit table rather than passing the extension straight to the
/// highlighter: several of its aliases happen to look like extensions (`py`,
/// `rs`, `kt`), so identity would appear to work and then silently mis-lex
/// everything it does not cover.
String? fileLanguageIdFor(String path) {
  final name = path.split('/').last.toLowerCase();
  var dot = name.indexOf('.');
  while (dot >= 0) {
    final language = _languageIdByExtension[name.substring(dot + 1)];
    if (language != null) return language;
    dot = name.indexOf('.', dot + 1);
  }
  return _languageIdByBasename[name];
}

/// Language ids by what follows a dot in the lowercase file name. A dotfile is
/// an extension with nothing in front of it.
final Map<String, String> _languageIdByExtension = {
  for (final MapEntry(key: language, value: extensions) in const {
    'json': 'json webmanifest geojson ipynb arb har map code-workspace',
    'jsonc': 'jsonc json5',
    'jsonl': 'jsonl ndjson',
    'yaml': 'yaml yml clang-format',
    'toml': 'toml',
    'ini':
        'ini cfg conf cnf editorconfig gitconfig gitmodules npmrc desktop '
        'service socket timer',
    'properties': 'properties',
    'env':
        'env env.local env.example env.sample env.development env.production '
        'env.test envrc',
    'ignore':
        'gitignore dockerignore npmignore ignore gitattributes eslintignore '
        'prettierignore',
    'xml':
        'xml plist xsd xsl xslt csproj props targets rss atom resx '
        'storyboard xib entitlements',
    'svg': 'svg',
    'html': 'html htm xhtml',
    'astro': 'astro',
    'ejs': 'ejs',
    'hbs': 'hbs handlebars',
    'jinja': 'jinja jinja2 j2 twig',
    'vue': 'vue',
    'svelte': 'svelte',
    'css': 'css',
    'scss': 'scss sass',
    'less': 'less',
    'pcss': 'pcss postcss',
    'c': 'c h',
    'cpp': 'cc cpp cxx hpp hh hxx ino',
    'objc': 'm mm',
    'csharp': 'cs',
    'dart': 'dart',
    'go': 'go',
    'java': 'java',
    'js': 'js mjs cjs',
    'jsx': 'jsx',
    'ts': 'ts mts cts',
    'tsx': 'tsx',
    'kotlin': 'kt kts',
    'rust': 'rs',
    'swift': 'swift',
    'scala': 'scala sbt',
    'groovy': 'groovy gradle',
    'python': 'py pyi pyw',
    'ruby': 'rb rake gemspec podspec',
    'php': 'php',
    'lua': 'lua',
    'r': 'r',
    'powershell': 'ps1 psm1 psd1',
    'bash': 'sh bash bashrc bash_profile profile',
    'zsh': 'zsh zshrc zshenv zprofile',
    'fish': 'fish',
    'dockerfile': 'dockerfile',
    'makefile': 'mk',
    'sql': 'sql',
    'proto': 'proto',
    'graphql': 'graphql gql',
    'hcl': 'tf tfvars hcl',
    'asm': 'asm s nasm',
    'awk': 'awk',
    'batch': 'bat cmd',
    'bibtex': 'bib',
    'cmake': 'cmake',
    'cuda': 'cu cuh',
    'elixir': 'ex exs',
    'erlang': 'erl hrl',
    'fortran': 'f90 f95 f03 f08',
    'fsharp': 'fs fsi fsx',
    'gdscript': 'gd',
    'glsl': 'glsl vert frag comp',
    'haskell': 'hs',
    'hlsl': 'hlsl',
    'jsonnet': 'jsonnet libsonnet',
    'julia': 'jl',
    'just': 'just',
    'latex': 'tex sty cls ltx',
    'lisp': 'lisp el clj cljs cljc edn scm',
    'metal': 'metal',
    'nim': 'nim nims',
    'nix': 'nix',
    'perl': 'pl pm',
    'prisma': 'prisma',
    'cython': 'pyx pxd',
    'solidity': 'sol',
    'starlark': 'bzl bazel star',
    'tcl': 'tcl',
    'verilog': 'sv svh vh',
    'vb': 'vb vbs',
    'vhdl': 'vhd vhdl',
    'vim': 'vim vimrc',
    'wgsl': 'wgsl',
    'zig': 'zig zon',
  }.entries)
    for (final extension in extensions.split(' ')) extension: language,
};

/// Extensions the code renderer claims — exactly those with a reader.
Set<String> get highlightableFileExtensions =>
    _languageIdByExtension.keys.toSet();

const Map<String, String> _languageIdByBasename = {
  'cmakelists.txt': 'cmake',
  'dockerfile': 'dockerfile',
  'containerfile': 'dockerfile',
  'makefile': 'makefile',
  'gnumakefile': 'makefile',
  'jenkinsfile': 'groovy',
  'gemfile': 'ruby',
  'rakefile': 'ruby',
  'podfile': 'ruby',
  'vagrantfile': 'ruby',
  'brewfile': 'ruby',
  'justfile': 'just',
  'go.mod': 'gomod',
  'go.work': 'gomod',
  'pipfile': 'toml',
  'cargo.lock': 'toml',
  'poetry.lock': 'toml',
  'uv.lock': 'toml',
  'pubspec.lock': 'yaml',
};

/// Whole file names the code renderer claims, where the extension says too
/// little.
Set<String> get highlightableFileBasenames =>
    _languageIdByBasename.keys.toSet();

/// Picks the renderer for one file, in the order a user can predict.
///
/// 1. an explicit user pin, 2. an exact file name, which says more than an
/// extension does (`CMakeLists.txt`), 3. the longest matching extension,
/// 4. an exact MIME match — but never off `application/octet-stream`, which the
/// broker guesses for most source, 5. [fallbackId], which is always registered
/// and never fails.
///
/// Ties break `plugin > built-in`: a plugin outranking a built-in is what
/// "tunable" means, and the header names the winner with a one-tap switch,
/// because a plugin winning silently is how a renderer becomes a phishing
/// surface.
FileRendererDescriptor resolveFileRenderer(
  List<FileRendererDescriptor> registry, {
  required String path,
  required String fallbackId,
  String? mimeType,
  String? pinnedRendererId,
}) {
  final fallback = registry.firstWhere((entry) => entry.id == fallbackId);
  if (pinnedRendererId != null) {
    for (final entry in registry) {
      if (entry.id == pinnedRendererId) return entry;
    }
  }

  final name = path.split('/').last.toLowerCase();
  final candidates = <FileRendererDescriptor>[];

  for (final entry in registry) {
    if (entry.basenames.contains(name)) candidates.add(entry);
  }
  if (candidates.isNotEmpty) return _preferred(candidates);

  // Longest extension first, so `.tar.gz` outranks `.gz`.
  var best = 0;
  for (final entry in registry) {
    for (final extension in entry.extensions) {
      if (name.endsWith('.$extension') && extension.length >= best) {
        if (extension.length > best) {
          best = extension.length;
          candidates.clear();
        }
        candidates.add(entry);
      }
    }
  }
  if (candidates.isNotEmpty) return _preferred(candidates);

  final mime = mimeType?.split(';').first.trim().toLowerCase();
  if (mime != null && mime.isNotEmpty && mime != 'application/octet-stream') {
    for (final entry in registry) {
      if (entry.mimeTypes.contains(mime)) candidates.add(entry);
    }
    if (candidates.isNotEmpty) return _preferred(candidates);
  }

  return fallback;
}

FileRendererDescriptor _preferred(List<FileRendererDescriptor> candidates) {
  for (final entry in candidates) {
    if (entry.source is PluginRendererSource) return entry;
  }
  return candidates.first;
}
