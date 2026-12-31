part of 'transcript_code_highlighter.dart';

/// The reader for a fence label or file language id, or null for none.
///
/// Readers are top-level finals, so each is built the first time its language
/// is shown.
_Lexer? _lexerFor(String language) => switch (language.trim().toLowerCase()) {
  'json' || 'jsonc' || 'json5' || 'jsonl' || 'ndjson' => const _JsonLexer(),
  'yaml' || 'yml' => const _YamlLexer(),
  'toml' => const _TomlLexer(),
  'ini' || 'conf' || 'cfg' || 'properties' => const _IniLexer(),
  'env' || 'dotenv' || 'ignore' => const _IniLexer(),
  'html' || 'htm' || 'xhtml' || 'xml' || 'svg' => const _MarkupLexer(),
  'vue' || 'svelte' => const _MarkupLexer(),
  'css' => const _CssLexer(),
  'scss' || 'sass' || 'less' => const _CssLexer(lineComments: true),
  'md' || 'markdown' || 'mdx' => const _MarkdownLexer(),
  'diff' || 'patch' => const _DiffLexer(),
  'bash' || 'sh' || 'shell' || 'zsh' || 'fish' || 'ksh' => _shell,
  'console' || 'shellsession' || 'shell-session' => _shell,
  'dockerfile' || 'docker' || 'containerfile' => _dockerfile,
  'makefile' || 'make' => _makefile,
  'js' || 'javascript' || 'mjs' || 'cjs' || 'ts' || 'typescript' => _script,
  'jsx' || 'tsx' => _scriptWithTags,
  'dart' => _dart,
  'py' || 'python' || 'python3' => _python,
  'go' || 'golang' => _go,
  'rs' || 'rust' => _rust,
  'c' || 'h' || 'cc' || 'cpp' || 'c++' || 'cxx' || 'hpp' => _cpp,
  'objc' || 'objective-c' || 'objectivec' => _cpp,
  'cs' || 'csharp' || 'c#' => _csharp,
  'java' => _java,
  'kt' || 'kts' || 'kotlin' => _kotlin,
  'swift' => _swift,
  'scala' => _scala,
  'groovy' || 'gradle' => _groovy,
  'rb' || 'ruby' => _ruby,
  'php' => _php,
  'lua' => _lua,
  'r' => _r,
  'ps1' || 'powershell' || 'pwsh' => _powershell,
  'sql' || 'sqlite' || 'mysql' || 'postgresql' || 'postgres' => _sql,
  'proto' || 'protobuf' => _proto,
  'graphql' || 'gql' => _graphql,
  'hcl' || 'tf' || 'terraform' => _hcl,
  'astro' || 'ejs' || 'hbs' || 'handlebars' => const _MarkupLexer(),
  'jinja' || 'jinja2' || 'twig' => const _MarkupLexer(),
  'pcss' || 'postcss' => const _CssLexer(lineComments: true),
  'asm' || 'assembly' || 'nasm' => _asm,
  'awk' => _awk,
  'bat' || 'batch' || 'cmd' => _batch,
  'bib' || 'bibtex' || 'latex' || 'tex' => const _LatexLexer(),
  'bzl' || 'bazel' || 'starlark' => _python,
  'clj' || 'clojure' || 'elisp' || 'lisp' || 'scheme' => _lisp,
  'cmake' => _cmake,
  'cuda' || 'glsl' || 'hlsl' || 'metal' => _shader,
  'elixir' || 'ex' || 'exs' => _elixir,
  'erl' || 'erlang' => _erlang,
  'f90' || 'fortran' => _fortran,
  'fs' || 'fsharp' || 'f#' => _fsharp,
  'gd' || 'gdscript' => _gdscript,
  'gomod' || 'go.mod' => _goModule,
  'haskell' || 'hs' => _haskell,
  'jl' || 'julia' => _julia,
  'jsonnet' => _jsonnet,
  'just' || 'justfile' => _makefile,
  'matlab' || 'octave' => _matlab,
  'nim' => _nim,
  'nix' => _nix,
  'perl' || 'pl' || 'pm' => _perl,
  'prisma' => _prisma,
  'pyx' || 'cython' => _python,
  'sol' || 'solidity' => _solidity,
  'systemverilog' || 'sv' || 'verilog' => _verilog,
  'tcl' => _tcl,
  'vb' || 'vbnet' => _visualBasic,
  'vhd' || 'vhdl' => _vhdl,
  'vim' || 'vimscript' => _vim,
  'wgsl' => _wgsl,
  'zig' => _zig,
  _ => null,
};

const _cComment = _Open('*/', TranscriptCodeTokenKind.comment);
const _htmlComment = _Open('-->', TranscriptCodeTokenKind.comment);
const _double = _Open('"', TranscriptCodeTokenKind.string, escapes: true);
const _single = _Open("'", TranscriptCodeTokenKind.string, escapes: true);
const _backtick = _Open('`', TranscriptCodeTokenKind.string, escapes: true);
const _rawDouble = _Open('"', TranscriptCodeTokenKind.string);
const _rawSingle = _Open("'", TranscriptCodeTokenKind.string);
const _double3 = _Open('"""', TranscriptCodeTokenKind.string, escapes: true);
const _single3 = _Open("'''", TranscriptCodeTokenKind.string, escapes: true);

const _literalWords = {
  'true', 'false', 'null', 'undefined', 'None', 'True', 'False', 'nil', //
  'NULL', 'TRUE', 'FALSE', 'nullptr', 'NaN', 'Infinity',
};

final _number = RegExp(
  r'0[xXbBoO][\da-fA-F_]+\w*|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?\w*',
);
final _typeName = RegExp(r'^_*[A-Z](?:[\w$]*[a-z][\w$]*)?$');
final _annotation = RegExp(r'@[A-Za-z_][\w.]*');
final _declaration = RegExp(r'\b(?:fn|fun|func|function|def)\s+$');
final _directive = RegExp(r'#\s*[a-z]+');
final _includePath = RegExp('<[^>]*>');
final _tagName = RegExp(r'[A-Za-z][\w.:-]*');
final _charOrLifetime = RegExp(r"'(?:\\.[^']*|[^'\\])'");

/// Bounded, because one that never closes is looked for again at the next `/`.
final _regexLiteral = RegExp(
  r'/(?![*/>])(?:\\.|\[(?:\\.|[^\]\\]){0,200}\]|[^/\\\[]){1,400}/[a-z]*',
);

/// Programming languages: words, quotes, numbers and comments.
final class _CodeLexer extends _Lexer {
  _CodeLexer({
    required String keywords,
    String soft = '',
    String types = '',
    this.lineComments = const ['//'],
    this.commentLine,
    this.blockComments = const {'/*': _cComment},
    this.longStrings = const {},
    this.quotes = '"\'',
    this.stringPrefixes = '',
    this.softLeads = false,
    this.ignoreCase = false,
    this.typeNames = true,
    this.pascalCalls = false,
    this.labels = false,
    this.assigned = false,
    this.variables = false,
    this.directives = false,
    this.lifetimes = false,
    this.regexes = false,
    this.tags = false,
    this.primes = false,
  }) : _keywords = _words(keywords),
       _soft = _words(soft),
       _types = _words(types);

  final Set<String> _keywords;

  /// Words that are keywords only in front of something else: `type Foo`, but
  /// not `type = 1` or `get(x)`.
  final Set<String> _soft;

  /// Whether those also have to start their line.
  final bool softLeads;
  final Set<String> _types;
  final List<String> lineComments;

  /// A comment that has to start its line, where the same mark means something
  /// else further on.
  final RegExp? commentLine;

  /// Constructs that cross lines, by what opens them.
  final Map<String, _Open> blockComments;
  final Map<String, _Open> longStrings;

  /// Quotes of strings that end with their line.
  final String quotes;

  /// Letters that may stand in front of a quote, as in `r"\d"`.
  final String stringPrefixes;
  final bool ignoreCase;

  /// Whether a capitalized word names a type.
  final bool typeNames;

  /// Whether functions are capitalized too.
  final bool pascalCalls;

  /// Whether `word:` names a key or an argument.
  final bool labels;

  /// Whether `word =` names an attribute.
  final bool assigned;

  /// Whether `$word` is a variable.
  final bool variables;

  /// Whether `#word` is a preprocessor directive.
  final bool directives;

  /// Whether `'a` is a lifetime, and only `'a'` a character.
  final bool lifetimes;
  final bool regexes;

  /// Whether `<word` opens an element.
  final bool tags;

  /// Whether `'` right after a name, number or bracket is not a quote: a
  /// transposed matrix, a primed name, `8'hFF` or `clk'event`.
  final bool primes;

  @override
  Object? line(_Cursor c, Object? state) {
    if (state is _Open && !state.take(c, c.index)) return state;
    if (state == null && commentLine?.matchAsPrefix(c.text) != null) {
      c.rest(TranscriptCodeTokenKind.comment);
      return null;
    }
    while (!c.done) {
      final unit = c.unit;
      if (_isSpace(unit)) {
        c.take(c.skipSpace(c.index), TranscriptCodeTokenKind.plain);
        continue;
      }
      final opened = _opened(c, blockComments) ?? _opened(c, longStrings);
      if (opened != null) {
        if (!opened.value.take(c, c.index + opened.key.length)) {
          return opened.value;
        }
        continue;
      }
      if (lineComments.any(c.at)) {
        c.rest(TranscriptCodeTokenKind.comment);
        break;
      }
      if (quotes.codeUnits.contains(unit) &&
          !(primes && unit == 0x27 && _afterValue(c))) {
        _quote(unit).take(c, c.index + 1);
      } else if (_isDigit(unit)) {
        c.take(c.match(_number)!, TranscriptCodeTokenKind.number);
      } else if (_isWordStart(unit)) {
        final open = _word(c);
        if (open != null) return open;
      } else {
        _mark(c, unit);
      }
    }
    return null;
  }

  static bool _afterValue(_Cursor c) {
    final before = c.unitAt(c.index - 1);
    return _isWordPart(before) ||
        const {0x27, 0x29, 0x2e, 0x5d, 0x7d}.contains(before);
  }

  static MapEntry<String, _Open>? _opened(_Cursor c, Map<String, _Open> all) {
    for (final entry in all.entries) {
      if (c.at(entry.key)) return entry;
    }
    return null;
  }

  static _Open _quote(int unit, {bool raw = false}) => switch (unit) {
    0x22 => raw ? _rawDouble : _double,
    0x27 => raw ? _rawSingle : _single,
    _ => _backtick,
  };

  /// Takes the word here, and returns the string it opens when it is the
  /// prefix of one that goes on past this line.
  _Open? _word(_Cursor c) {
    var to = c.index + 1;
    while (to < c.end && _isWordPart(c.text.codeUnitAt(to))) {
      to++;
    }
    final word = c.text.substring(c.index, to);
    final next = c.unitAt(to);
    if (stringPrefixes.isNotEmpty &&
        word.length <= 2 &&
        (next == 0x22 || next == 0x27) &&
        word.split('').every(stringPrefixes.contains)) {
      final raw = word.toLowerCase().contains('r');
      for (final MapEntry(key: mark, value: open) in longStrings.entries) {
        if (!c.text.startsWith(mark, to)) continue;
        final body = raw ? _Open(open.close, open.kind) : open;
        return body.take(c, to + mark.length) ? null : body;
      }
      _quote(next, raw: raw).take(c, to + 1);
      return null;
    }
    c.take(to, _kindOf(c, word, to, next));
    return null;
  }

  TranscriptCodeTokenKind _kindOf(_Cursor c, String word, int to, int next) {
    if (variables && word.startsWith(r'$')) return TranscriptCodeTokenKind.name;
    final known = ignoreCase ? word.toLowerCase() : word;
    final after = c.unitAt(c.skipSpace(to));
    // `foo.default` is a member whatever the word is; `..default` is not.
    final member =
        c.unitAt(c.index - 1) == 0x2e && c.unitAt(c.index - 2) != 0x2e;
    if (!member) {
      // `key:`, or an optional `key?:`; not `scope::name`.
      final colon = next == 0x3f ? to + 1 : to;
      if (labels &&
          c.unitAt(colon) == 0x3a &&
          c.unitAt(colon + 1) != 0x3a &&
          known != 'default') {
        return TranscriptCodeTokenKind.name;
      }
      if (assigned && after == 0x3d && c.unitAt(c.skipSpace(to) + 1) != 0x3d) {
        return TranscriptCodeTokenKind.name;
      }
      if (_keywords.contains(known)) return TranscriptCodeTokenKind.keyword;
      if (_soft.contains(known) &&
          _isSpace(next) &&
          !'=.,;:)?'.codeUnits.contains(after) &&
          (!softLeads || c.skipSpace(0) == c.index)) {
        return TranscriptCodeTokenKind.keyword;
      }
      if (_literalWords.contains(ignoreCase ? known : word)) {
        return TranscriptCodeTokenKind.literal;
      }
      if (_types.contains(known)) return TranscriptCodeTokenKind.type;
    }
    // `vec![…]`
    if (lifetimes &&
        next == 0x21 &&
        const {0x28, 0x5b, 0x7b}.contains(c.unitAt(to + 1))) {
      return TranscriptCodeTokenKind.name;
    }
    final type = typeNames && _typeName.hasMatch(word);
    if (next == 0x28 && (!type || pascalCalls || member)) {
      return TranscriptCodeTokenKind.name;
    }
    if (type) return TranscriptCodeTokenKind.type;
    // `fn read<T>(…)`
    if (next == 0x3c &&
        _declaration.hasMatch(
          c.text.substring(math.max(c.index - 12, 0), c.index),
        )) {
      return TranscriptCodeTokenKind.name;
    }
    // `<a href="…">` in a script.
    if (tags &&
        next == 0x3d &&
        const {0x22, 0x27, 0x7b}.contains(c.unitAt(to + 1))) {
      return TranscriptCodeTokenKind.name;
    }
    return TranscriptCodeTokenKind.plain;
  }

  void _mark(_Cursor c, int unit) {
    if (unit == 0x40) {
      final to = c.match(_annotation) ?? c.index + 1;
      c.take(to, TranscriptCodeTokenKind.type);
      return;
    }
    if (unit == 0x23 && directives) {
      final to = c.match(_directive);
      if (to != null) {
        c
          ..take(to, TranscriptCodeTokenKind.keyword)
          ..take(c.skipSpace(to), TranscriptCodeTokenKind.plain);
        final path = c.done ? null : c.match(_includePath);
        if (path != null) c.take(path, TranscriptCodeTokenKind.string);
        return;
      }
    }
    if (unit == 0x27 && lifetimes) {
      final char = c.match(_charOrLifetime);
      if (char != null) {
        c.take(char, TranscriptCodeTokenKind.string);
        return;
      }
      var to = c.index + 1;
      while (to < c.end && _isWordPart(c.text.codeUnitAt(to))) {
        to++;
      }
      c.take(to, TranscriptCodeTokenKind.type);
      return;
    }
    if (unit == 0x2f && regexes && _startsValue(c)) {
      final to = c.match(_regexLiteral);
      if (to != null) {
        c.take(to, TranscriptCodeTokenKind.string);
        return;
      }
    }
    if (unit == 0x3c && tags && !_isWordPart(c.unitAt(c.index - 1))) {
      final name = c.index + (c.unitAt(c.index + 1) == 0x2f ? 2 : 1);
      final match = _tagName.matchAsPrefix(c.text, name);
      if (match != null) {
        c
          ..take(name, TranscriptCodeTokenKind.operator)
          ..take(
            match.end,
            _typeName.hasMatch(match[0]!)
                ? TranscriptCodeTokenKind.type
                : TranscriptCodeTokenKind.keyword,
          );
        return;
      }
    }
    c.take(
      c.index + 1,
      _isOperator(unit)
          ? TranscriptCodeTokenKind.operator
          : TranscriptCodeTokenKind.plain,
    );
  }

  /// Whether a `/` here would start a regular expression, not divide.
  static bool _startsValue(_Cursor c) {
    var at = c.index - 1;
    while (at >= 0 && _isSpace(c.text.codeUnitAt(at))) {
      at--;
    }
    if (at < 0) return true;
    if ('(,=:[!&|?{};+*%~^>'.codeUnits.contains(c.text.codeUnitAt(at))) {
      return true;
    }
    return at >= 5 && c.text.startsWith('return', at - 5);
  }
}

const Map<String, _Open> _tripleQuotes = {'"""': _double3, "'''": _single3};

final _CodeLexer _script = _newScript(tags: false);
final _CodeLexer _scriptWithTags = _newScript(tags: true);

_CodeLexer _newScript({required bool tags}) => _CodeLexer(
  keywords:
      'break case catch class const continue debugger default delete do else '
      'enum export extends finally for function if implements import in '
      'instanceof interface let new package private protected public return '
      'static super switch this throw try typeof var void while with yield '
      'await async',
  soft:
      'abstract as asserts declare from get infer is keyof module namespace '
      'of override readonly satisfies set type unique',
  types: 'any bigint boolean never number object string symbol unknown',
  longStrings: const {'`': _backtick},
  labels: true,
  regexes: true,
  tags: tags,
);

final _dart = _CodeLexer(
  keywords:
      'assert await break case catch class const continue default do else '
      'enum extends final finally for if in is late new rethrow return super '
      'switch this throw try var while with yield',
  soft:
      'abstract as async base covariant deferred export extension external '
      'factory get hide implements import interface library mixin of on '
      'operator part required sealed set show static sync typedef when',
  types: 'bool double dynamic int num void',
  longStrings: _tripleQuotes,
  stringPrefixes: 'r',
  labels: true,
);

final _python = _CodeLexer(
  keywords:
      'and as assert async await break class continue def del elif else '
      'except finally for from global if import in is lambda nonlocal not or '
      'pass raise return try while with yield self cls',
  soft: 'match case type',
  softLeads: true,
  types:
      'bool bytes complex dict float frozenset int list object set str tuple',
  lineComments: const ['#'],
  blockComments: const {},
  longStrings: _tripleQuotes,
  stringPrefixes: 'rRbBfFuU',
);

final _go = _CodeLexer(
  keywords:
      'break case chan const continue default defer else fallthrough for func '
      'go goto if import interface map package range return select struct '
      'switch type var',
  types:
      'any bool byte comparable complex64 complex128 error float32 float64 '
      'int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 '
      'uintptr',
  longStrings: const {'`': _Open('`', TranscriptCodeTokenKind.string)},
  pascalCalls: true,
);

final _rust = _CodeLexer(
  keywords:
      'as async await break const continue crate dyn else enum extern fn for '
      'if impl in let loop match mod move mut pub ref return self Self static '
      'struct super trait type unsafe use where while',
  types:
      'bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 '
      'usize',
  quotes: '"',
  stringPrefixes: 'rb',
  lifetimes: true,
);

final _cpp = _CodeLexer(
  keywords:
      'alignas alignof asm auto break case catch class concept const '
      'consteval constexpr constinit const_cast continue co_await co_return '
      'co_yield decltype default delete do dynamic_cast else enum explicit '
      'export extern final for friend goto if inline mutable namespace new '
      'noexcept operator override private protected public register '
      'reinterpret_cast requires restrict return sizeof static static_assert '
      'static_cast struct switch template this throw try typedef typeid '
      'typename union using virtual volatile while',
  types:
      'bool char double float int int8_t int16_t int32_t int64_t long short '
      'signed size_t ssize_t uint8_t uint16_t uint32_t uint64_t unsigned void '
      'wchar_t',
  pascalCalls: true,
  directives: true,
);

final _csharp = _CodeLexer(
  keywords:
      'abstract as base break case catch checked class const continue default '
      'delegate do else enum event explicit extern finally fixed for foreach '
      'goto if implicit in interface internal is lock namespace new operator '
      'out override params private protected public readonly ref return '
      'sealed sizeof stackalloc static struct switch this throw try typeof '
      'unchecked unsafe using virtual volatile while',
  soft:
      'add async await get init partial record remove required set var '
      'when where with yield',
  types:
      'bool byte char decimal double dynamic float int long object sbyte '
      'short string uint ulong ushort void',
  longStrings: const {'"""': _double3},
  pascalCalls: true,
  directives: true,
);

final _java = _CodeLexer(
  keywords:
      'abstract assert break case catch class const continue default do else '
      'enum extends final finally for goto if implements import instanceof '
      'interface native new package private protected public return static '
      'strictfp super switch synchronized this throw throws transient try '
      'var volatile while',
  soft: 'permits record sealed when yield',
  types: 'boolean byte char double float int long short void',
  longStrings: const {'"""': _double3},
);

final _kotlin = _CodeLexer(
  keywords:
      'as break class continue do else for fun if in interface is object '
      'package return super this throw try typealias val var when while',
  soft:
      'abstract actual annotation by catch companion const constructor '
      'crossinline data enum expect external final finally get import infix '
      'init inline inner internal lateinit noinline open operator out '
      'override private protected public reified sealed set suspend tailrec '
      'value vararg where',
  longStrings: const {'"""': _Open('"""', TranscriptCodeTokenKind.string)},
);

final _swift = _CodeLexer(
  keywords:
      'as associatedtype await break case catch class continue default defer '
      'deinit do else enum extension fallthrough fileprivate for func guard '
      'if import in init inout internal is let operator precedencegroup '
      'private protocol public repeat rethrows return self Self static struct '
      'subscript super switch throw throws try typealias var where while',
  soft:
      'actor any async convenience dynamic final get indirect infix lazy '
      'mutating nonisolated nonmutating open optional override postfix prefix '
      'required set some unowned weak willSet didSet',
  longStrings: const {'"""': _double3},
  quotes: '"',
  directives: true,
);

final _scala = _CodeLexer(
  keywords:
      'abstract case catch class def do else enum export extends final '
      'finally for given if implicit import lazy match new object override '
      'package private protected return sealed super then this throw trait '
      'try type val var while with yield',
  longStrings: const {'"""': _Open('"""', TranscriptCodeTokenKind.string)},
);

final _groovy = _CodeLexer(
  keywords:
      'abstract as assert break case catch class continue def default do else '
      'enum extends final finally for if implements import in instanceof '
      'interface new package private protected public return static super '
      'switch this throw throws trait try void while',
  types: 'boolean byte char double float int long short',
  longStrings: _tripleQuotes,
  labels: true,
);

final _ruby = _CodeLexer(
  keywords:
      'alias and begin break case class def defined? do else elsif end ensure '
      'for if in module next not or redo rescue retry return self super then '
      'undef unless until when while yield require require_relative include '
      'extend attr_accessor attr_reader attr_writer private protected public '
      'raise',
  lineComments: const ['#'],
  blockComments: const {},
  labels: true,
);

final _php = _CodeLexer(
  keywords:
      'abstract and array as break callable case catch class clone const '
      'continue declare default do echo else elseif empty enddeclare endfor '
      'endforeach endif endswitch endwhile enum extends final finally fn for '
      'foreach function global goto if implements include include_once '
      'instanceof insteadof interface isset list match namespace new or print '
      'private protected public readonly require require_once return static '
      'switch throw trait try unset use var while xor yield php',
  types: 'bool float int iterable mixed never object string void',
  lineComments: const ['//', '#'],
  variables: true,
);

final _lua = _CodeLexer(
  keywords:
      'and break do else elseif end for function goto if in local not or '
      'repeat return then until while self',
  lineComments: const ['--'],
  blockComments: const {
    '--[[': _Open(']]', TranscriptCodeTokenKind.comment),
  },
  longStrings: const {'[[': _Open(']]', TranscriptCodeTokenKind.string)},
  typeNames: false,
);

final _r = _CodeLexer(
  keywords:
      'break else for function if in next repeat return while library '
      'require',
  lineComments: const ['#'],
  blockComments: const {},
  typeNames: false,
);

final _powershell = _CodeLexer(
  keywords:
      'begin break catch class continue data do dynamicparam else elseif end '
      'enum exit filter finally for foreach from function hidden if in param '
      'process return static switch throw trap try until using while',
  lineComments: const ['#'],
  blockComments: const {'<#': _Open('#>', TranscriptCodeTokenKind.comment)},
  longStrings: const {
    '@"': _Open('"@', TranscriptCodeTokenKind.string),
    "@'": _Open("'@", TranscriptCodeTokenKind.string),
  },
  ignoreCase: true,
  pascalCalls: true,
  variables: true,
);

final _sql = _CodeLexer(
  keywords:
      'add all alter analyze and any as asc begin between by cascade case '
      'check collate column commit conflict constraint create cross database '
      'default delete desc distinct do drop else end except exists explain '
      'filter for foreign from full function grant group having if ignore in '
      'index inner insert intersect into is join key left like limit natural '
      'not nothing null on or order outer over partition pragma primary '
      'recursive references rename replace returning revoke right rollback '
      'row rows schema select set table then to transaction trigger truncate '
      'union unique update using vacuum values view when where window with',
  types:
      'bigint bigserial blob bool boolean bytea char date datetime decimal '
      'double float int integer json jsonb numeric real serial smallint text '
      'time timestamp timestamptz tinyint uuid varchar',
  lineComments: const ['--'],
  quotes: '"\'`',
  ignoreCase: true,
  typeNames: false,
);

final _proto = _CodeLexer(
  keywords:
      'enum extend extensions import map message oneof option optional '
      'package public repeated required reserved returns rpc service stream '
      'syntax to weak',
  types:
      'bool bytes double fixed32 fixed64 float int32 int64 sfixed32 sfixed64 '
      'sint32 sint64 string uint32 uint64',
);

final _graphql = _CodeLexer(
  keywords:
      'directive enum extend fragment implements input interface mutation on '
      'query repeatable scalar schema subscription type union',
  types: 'Boolean Float ID Int String',
  lineComments: const ['#'],
  blockComments: const {},
  longStrings: const {'"""': _double3},
  labels: true,
  variables: true,
);

final _hcl = _CodeLexer(
  keywords:
      'data dynamic else endfor endif for if in locals module moved output '
      'provider resource terraform variable',
  types: 'any bool list map number object set string tuple',
  lineComments: const ['#', '//'],
  assigned: true,
);

final _haskell = _CodeLexer(
  keywords:
      'as case class data default deriving do else family forall foreign if '
      'import in infix infixl infixr instance let module newtype of qualified '
      'then type where',
  lineComments: const ['--'],
  blockComments: const {'{-': _Open('-}', TranscriptCodeTokenKind.comment)},
  primes: true,
);

final _fsharp = _CodeLexer(
  keywords:
      'abstract and as assert async base begin class default do done downcast '
      'elif else end exception extern finally for fun function if in inherit '
      'inline interface internal lazy let match member module mutable '
      'namespace new not of open or override private public rec return static '
      'struct task then to try type upcast use val when while with yield',
  types: 'bool byte char decimal float int int64 list obj option seq string',
  blockComments: const {'(*': _Open('*)', TranscriptCodeTokenKind.comment)},
  longStrings: const {'"""': _Open('"""', TranscriptCodeTokenKind.string)},
  primes: true,
);

final _elixir = _CodeLexer(
  keywords:
      'after alias and case catch cond def defdelegate defexception defguard '
      'defimpl defmacro defmacrop defmodule defp defprotocol defstruct do '
      'else end fn for if import in not or quote raise receive require rescue '
      'reraise throw try unless unquote use when with',
  lineComments: const ['#'],
  blockComments: const {},
  longStrings: _tripleQuotes,
  labels: true,
);

final _erlang = _CodeLexer(
  keywords:
      'after and andalso begin bnot bor bsl bsr bxor case catch cond div else '
      'end fun if let maybe not of or orelse receive rem try when xor module '
      'export import record define include include_lib behaviour spec type',
  lineComments: const ['%'],
  blockComments: const {},
);

final _lisp = _CodeLexer(
  keywords:
      'and begin case cond declare def defclass defcustom defgeneric define '
      'defmacro defmethod defn defonce defpackage defparameter defprotocol '
      'defrecord defstruct defsubst defun defvar do doseq dotimes fn for if '
      'lambda let letrec loop not ns or progn provide quote recur require '
      'setf setq t unless when while',
  lineComments: const [';'],
  blockComments: const {'#|': _Open('|#', TranscriptCodeTokenKind.comment)},
  longStrings: const {'"': _double},
  quotes: '',
  typeNames: false,
);

final _julia = _CodeLexer(
  keywords:
      'abstract baremodule begin break catch const continue do else elseif '
      'end export finally for function global if import in isa let local '
      'macro module mutable primitive quote return struct try type using '
      'where while',
  lineComments: const ['#'],
  blockComments: const {'#=': _Open('=#', TranscriptCodeTokenKind.comment)},
  longStrings: const {'"""': _double3},
  quotes: '"\'`',
  primes: true,
);

final _matlab = _CodeLexer(
  keywords:
      'break case catch classdef continue else elseif end endfor endfunction '
      'endif endwhile enumeration events for function global if methods '
      'otherwise parfor persistent properties return spmd switch try unwind '
      'while',
  lineComments: const ['%', '...'],
  blockComments: const {'%{': _Open('%}', TranscriptCodeTokenKind.comment)},
  typeNames: false,
  primes: true,
);

final _fortran = _CodeLexer(
  keywords:
      'abstract allocatable allocate associate block call case class close '
      'concurrent contains continue cycle deallocate dimension do else elseif '
      'elsewhere end enddo endfunction endif endmodule endprogram '
      'endsubroutine exit extends function if implicit import in inout '
      'intent interface intrinsic module none only open optional out '
      'parameter pointer print private procedure program public pure read '
      'recursive result return save select stop subroutine target then type '
      'use where while write',
  types: 'character complex double integer logical precision real',
  lineComments: const ['!'],
  blockComments: const {},
  ignoreCase: true,
  typeNames: false,
);

final _perl = _CodeLexer(
  keywords:
      'and bless chomp defined delete die do each else elsif eval exists for '
      'foreach goto if join keys last local map my next no not open or our '
      'package print printf push redo require return say shift sort split sub '
      'tie undef unless unshift until use values wantarray warn while',
  lineComments: const ['#'],
  blockComments: const {},
  quotes: '"\'`',
  variables: true,
);

final _zig = _CodeLexer(
  keywords:
      'align allowzero and anyframe anytype asm async await break callconv '
      'catch comptime const continue defer else enum errdefer error export '
      'extern fn for if inline linksection noalias noinline nosuspend opaque '
      'or orelse packed pub resume return struct suspend switch test '
      'threadlocal try union unreachable usingnamespace var volatile while',
  types:
      'anyerror anyopaque bool c_int c_uint comptime_float comptime_int f16 '
      'f32 f64 i8 i16 i32 i64 i128 isize noreturn type u8 u16 u32 u64 u128 '
      'usize void',
);

final _nim = _CodeLexer(
  keywords:
      'addr and as asm bind block break case cast concept const continue '
      'converter defer discard distinct div do elif else end enum except '
      'export finally for from func if import in include interface is isnot '
      'iterator let macro method mixin mod not notin object of or out proc '
      'ptr raise ref return shl shr static template try tuple type using var '
      'when while xor yield',
  types: 'bool char cstring float int int64 seq string uint uint8 void',
  lineComments: const ['#'],
  blockComments: const {'#[': _Open(']#', TranscriptCodeTokenKind.comment)},
  longStrings: const {'"""': _Open('"""', TranscriptCodeTokenKind.string)},
  primes: true,
);

final _nix = _CodeLexer(
  keywords: 'assert else if in inherit let or rec then with',
  lineComments: const ['#'],
  longStrings: const {
    "''": _Open("''", TranscriptCodeTokenKind.string),
    '"': _double,
  },
  quotes: '',
  typeNames: false,
  assigned: true,
);

final _solidity = _CodeLexer(
  keywords:
      'abstract anonymous as assembly break calldata catch constant '
      'constructor continue contract delete do else emit enum error event '
      'external fallback final for function if immutable import indexed '
      'interface internal is library mapping memory modifier new override '
      'payable pragma private public pure receive return returns revert '
      'storage struct throw try type unchecked using view virtual while',
  types:
      'address bool byte bytes bytes4 bytes20 bytes32 int int256 string uint '
      'uint8 uint16 uint32 uint64 uint128 uint160 uint256 var',
);

final _gdscript = _CodeLexer(
  keywords:
      'and as assert await break breakpoint class class_name const continue '
      'elif else enum export extends for func if in is match not onready or '
      'pass preload return self setget signal static super tool var while '
      'yield',
  types: 'bool float int void',
  lineComments: const ['#'],
  blockComments: const {},
  longStrings: _tripleQuotes,
);

const _shaderKeywords =
    'attribute break buffer case const constant continue default device '
    'discard do else flat for fragment global highp if in inline inout '
    'invariant kernel layout lowp mediump namespace out precision return '
    'shared static struct switch template thread threadgroup typedef uniform '
    'using varying vertex void while';

final _shader = _CodeLexer(
  keywords:
      '$_shaderKeywords __constant__ __device__ __global__ __host__ '
      '__kernel__ __shared__',
  types:
      'bool bvec2 bvec3 bvec4 char dim3 double float float2 float2x2 float3 '
      'float3x3 float4 float4x4 half half2 half3 half4 int int2 int3 int4 '
      'ivec2 ivec3 ivec4 long mat2 mat3 mat4 sampler sampler2D sampler3D '
      'samplerCube short size_t uint uint2 uint3 uint4 unsigned uvec2 uvec3 '
      'uvec4 vec2 vec3 vec4',
  directives: true,
);

final _wgsl = _CodeLexer(
  keywords:
      'alias break case const const_assert continue continuing default '
      'diagnostic discard else enable fn for if let loop override requires '
      'return struct switch var while',
  types:
      'array atomic bool f16 f32 i32 mat2x2 mat3x3 mat4x4 ptr sampler '
      'texture_2d texture_storage_2d u32 vec2 vec2f vec3 vec3f vec4 vec4f',
);

final _verilog = _CodeLexer(
  keywords:
      'always always_comb always_ff always_latch assert assign begin case '
      'casex casez class default else end endcase endclass endfunction '
      'endgenerate endinterface endmodule endpackage endtask enum for forever '
      'function generate genvar if import initial inout input interface '
      'localparam modport module negedge or output package parameter posedge '
      'repeat return struct task typedef unique virtual while',
  types: 'bit byte int integer logic real reg shortint signed time wire',
  quotes: '"',
  typeNames: false,
);

final _vhdl = _CodeLexer(
  keywords:
      'after all and architecture array assert attribute begin block body '
      'buffer case component configuration constant downto else elsif end '
      'entity exit file for function generate generic if impure in inout is '
      'library loop map mod nand next nor not null of on open or others out '
      'package port procedure process pure range record rem report return '
      'select severity signal sll srl subtype then to type until use variable '
      'wait when while with xnor xor',
  types:
      'bit bit_vector boolean integer natural positive real signed '
      'std_logic std_logic_vector string time unsigned',
  lineComments: const ['--'],
  ignoreCase: true,
  typeNames: false,
  primes: true,
);

final _asm = _CodeLexer(
  keywords:
      'adc add and b bl blr bne beq br bx call cbnz cbz cmp dec div extern '
      'global globl idiv imul inc int ja jb je jg jge jl jle jmp jne jnz jz '
      'ldp ldr lea leave li loop lw mov movabs movaps movl movq movsx movz '
      'movzx mul neg nop not or pop push ret retq section sar shl shr stp str '
      'sub sw syscall test tst xor xorps',
  // A `#` further on is a constant: `mov x0, #16`.
  lineComments: const [';', '//'],
  commentLine: RegExp(r'\s*#'),
  ignoreCase: true,
  typeNames: false,
  labels: true,
);

final _cmake = _CodeLexer(
  keywords:
      'break cmake_minimum_required continue else elseif endforeach '
      'endfunction endif endmacro endwhile foreach function if include macro '
      'project return set unset while and or not matches strequal version_less '
      'version_greater exists defined target in lists',
  lineComments: const ['#'],
  blockComments: const {'#[[': _Open(']]', TranscriptCodeTokenKind.comment)},
  longStrings: const {
    '[[': _Open(']]', TranscriptCodeTokenKind.string),
    '"': _double,
  },
  quotes: '',
  ignoreCase: true,
  typeNames: false,
);

final _jsonnet = _CodeLexer(
  keywords:
      'assert else error for function if import importstr in local self super '
      'then tailstrict',
  lineComments: const ['//', '#'],
  longStrings: const {'|||': _Open('|||', TranscriptCodeTokenKind.string)},
  typeNames: false,
  labels: true,
);

final _prisma = _CodeLexer(
  keywords: 'datasource enum generator model type view',
  types: 'BigInt Boolean Bytes DateTime Decimal Float Int Json String',
  assigned: true,
);

final _visualBasic = _CodeLexer(
  keywords:
      'addhandler addressof and andalso as byref byval call case catch class '
      'const continue declare delegate dim do each else elseif end enum event '
      'exit finally for friend function get gosub goto handles if implements '
      'imports in inherits interface is isnot let loop me mod module '
      'mustinherit mustoverride mybase namespace new next not of on operator '
      'option optional or orelse overridable overrides paramarray partial '
      'preserve private property protected public raiseevent readonly redim '
      'return select set shadows shared static step stop structure sub then '
      'throw to try until using wend when while with xor',
  types:
      'boolean byte char date decimal double integer long object sbyte short '
      'single string variant',
  lineComments: const ["'"],
  commentLine: RegExp(r'\s*rem\b', caseSensitive: false),
  blockComments: const {},
  quotes: '"',
  ignoreCase: true,
  typeNames: false,
);

final _batch = _CodeLexer(
  keywords:
      'call cd choice cls copy defined del do echo else enabledelayedexpansion '
      'endlocal equ errorlevel exist exit for geq goto gtr if in leq lss md '
      'mkdir move neq not nul pause popd pushd rd ren rmdir set setlocal shift '
      'start title type xcopy',
  lineComments: const [],
  commentLine: RegExp(r'\s*@?(?:rem\b|::)', caseSensitive: false),
  blockComments: const {},
  quotes: '"',
  ignoreCase: true,
  typeNames: false,
);

final _vim = _CodeLexer(
  keywords:
      'abort au augroup autocmd break call catch command continue echo echom '
      'echomsg else elseif end endfor endfunction endif endtry endwhile '
      'execute finally finish for function highlight if in inoremap let map '
      'nmap nnoremap noremap normal onoremap return runtime set setlocal '
      'silent source syntax throw tnoremap try unlet vmap vnoremap while xmap',
  lineComments: const [],
  commentLine: RegExp(r'\s*"'),
  blockComments: const {},
  typeNames: false,
);

final _tcl = _CodeLexer(
  keywords:
      'after append array break catch continue dict else elseif error eval '
      'exec exit expr for foreach format global if incr info join lappend '
      'lindex list llength lrange namespace package proc puts regexp regsub '
      'rename return set source split string switch then trace unset uplevel '
      'upvar variable while',
  lineComments: const [],
  commentLine: RegExp(r'\s*#'),
  blockComments: const {},
  longStrings: const {'"': _double},
  quotes: '',
  typeNames: false,
  variables: true,
);

final _awk = _CodeLexer(
  keywords:
      'BEGIN END break continue delete do else exit for function getline gsub '
      'if in index length match next nextfile print printf return split '
      'sprintf sub substr system tolower toupper while',
  lineComments: const ['#'],
  blockComments: const {},
  quotes: '"',
  typeNames: false,
  variables: true,
  regexes: true,
);

final _goModule = _CodeLexer(
  keywords:
      'exclude go ignore module replace require retract tool toolchain use',
  quotes: '"`',
  typeNames: false,
);

final _latexCommand = RegExp(r'\\(?:[A-Za-z@]+\*?|.)');
final _latexEntry = RegExp('@[A-Za-z]+');
final _latexField = RegExp(r'[A-Za-z][\w-]*(?=\s*=)');
final _latexEnvironment = RegExp(r'\\(?:begin|end)$');
final _latexArgument = RegExp(r'\{[^{}\\]*\}');

/// LaTeX and BibTeX: commands, environments, formulas and entries.
final class _LatexLexer extends _Lexer {
  const _LatexLexer();

  @override
  Object? line(_Cursor c, Object? state) {
    while (!c.done) {
      final unit = c.unit;
      if (unit == 0x25) {
        c.rest(TranscriptCodeTokenKind.comment);
      } else if (c.match(_latexCommand) case final to?) {
        final command = c.text.substring(c.index, to);
        c.take(to, TranscriptCodeTokenKind.keyword);
        if (_latexEnvironment.hasMatch(command)) {
          final name = c.done ? null : c.match(_latexArgument);
          if (name != null) c.take(name, TranscriptCodeTokenKind.type);
        }
      } else if (c.match(_latexEntry) case final to? when c.afterSpace) {
        c.take(to, TranscriptCodeTokenKind.keyword);
      } else if (c.match(_latexField) case final to? when c.afterSpace) {
        c.take(to, TranscriptCodeTokenKind.name);
      } else if (_isDigit(unit)) {
        c.take(c.match(_number)!, TranscriptCodeTokenKind.number);
      } else if (_isWordStart(unit) && unit != 0x24) {
        var to = c.index + 1;
        while (to < c.end && _isWordPart(c.text.codeUnitAt(to))) {
          if (c.text.codeUnitAt(to) == 0x24) break;
          to++;
        }
        c.take(to, TranscriptCodeTokenKind.plain);
      } else {
        c.take(
          c.index + 1,
          _isOperator(unit) || unit == 0x24
              ? TranscriptCodeTokenKind.operator
              : TranscriptCodeTokenKind.plain,
        );
      }
    }
    return null;
  }
}

/// A here-document, until the line that is only [word].
final class _Heredoc {
  const _Heredoc(this.word);
  final String word;
}

/// Marks a shell line that carries on the one above it.
const Symbol _continued = #continued;

final _shellVariable = RegExp(r'\$(?:\w+|\{[^}]*\}?|[?#@*!$-])');
final _shellHeredoc = RegExp(r'''<<-?\s*(["']?)([A-Za-z_]\w*)\1''');
final _shellRedirect = RegExp(r'&>>?|\d*(?:>>?|<)(?:&(?:\d+|-))?');
final _shellWord = RegExp(r'''[^\s"'`$|&;()<>\\]+''');
final _shellAssignment = RegExp(r'[A-Za-z_]\w*(?=\+?=)');
final _shellOption = RegExp(r'--?[A-Za-z][\w-]*');
final _wholeNumber = RegExp(r'^[+-]?\d+(?:\.\d+)?$');

/// Shell scripts and commands: what runs, its options, quotes and variables.
final class _ShellLexer extends _Lexer {
  _ShellLexer({String instructions = '', String keywords = ''})
    : _instructions = _words(instructions),
      _keywords = _words(keywords);

  /// Words that start a line of their own kind, as in a Dockerfile.
  final Set<String> _instructions;

  /// Keywords beyond the shell's own.
  final Set<String> _keywords;

  /// Keywords a command follows.
  static const _leading = {'if', 'then', 'elif', 'else', 'while', 'until'};

  static const _reserved = {
    'do', 'done', 'fi', 'for', 'case', 'esac', 'select', 'function', //
    'return', 'break', 'continue', 'export', 'local', 'declare', 'readonly',
    'unset', 'set', 'shift', 'trap', 'exit', 'source', 'alias', 'eval',
  };

  /// Commands that run the command after them.
  static const _wrappers = {
    'sudo', 'exec', 'env', 'nohup', 'time', 'command', 'xargs', //
  };

  @override
  Object? line(_Cursor c, Object? state) {
    if (state is _Heredoc) {
      final ends = c.text.substring(c.index, c.end).trim() == state.word;
      c.rest(
        ends ? TranscriptCodeTokenKind.type : TranscriptCodeTokenKind.string,
      );
      return ends ? null : state;
    }
    if (state is _Open && !state.take(c, c.index)) return state;
    // Whether the next word is what runs.
    var command = state == null;
    var loop = false;
    _Heredoc? heredoc;
    if (command && _instructions.isNotEmpty) command = _instruction(c);
    while (!c.done) {
      final unit = c.unit;
      if (_isSpace(unit)) {
        c.take(c.skipSpace(c.index), TranscriptCodeTokenKind.plain);
        continue;
      }
      if (unit == 0x23 && c.afterSpace) {
        c.rest(TranscriptCodeTokenKind.comment);
        break;
      }
      if (unit == 0x22 || unit == 0x27) {
        final open = unit == 0x22 ? _double : _rawSingle;
        if (!open.take(c, c.index + 1)) return open;
        command = false;
        continue;
      }
      if (unit == 0x24) {
        final variable = c.match(_shellVariable);
        if (variable != null) {
          c.take(variable, TranscriptCodeTokenKind.name);
          command = false;
        } else {
          final next = c.unitAt(c.index + 1);
          // `$(` starts a command, and so does a prompt.
          command = next == 0x28 || (c.index == 0 && _isSpace(next));
          c.take(
            c.index + (next == 0x28 ? 2 : 1),
            TranscriptCodeTokenKind.operator,
          );
        }
        continue;
      }
      if (unit == 0x5c) {
        if (c.skipSpace(c.index + 1) >= c.end) {
          c.rest(TranscriptCodeTokenKind.operator);
          return heredoc ?? _continued;
        }
        c.take(math.min(c.index + 2, c.end), TranscriptCodeTokenKind.plain);
        continue;
      }
      if (c.at('<<<')) {
        c.take(c.index + 3, TranscriptCodeTokenKind.operator);
        continue;
      }
      final here = _shellHeredoc.matchAsPrefix(c.text, c.index);
      if (here != null) {
        heredoc = _Heredoc(here[2]!);
        c.take(here.end, TranscriptCodeTokenKind.type);
        continue;
      }
      final redirect = c.match(_shellRedirect);
      if (redirect != null) {
        c.take(redirect, TranscriptCodeTokenKind.operator);
        command = false;
        continue;
      }
      final to = c.match(_shellWord);
      if (to == null) {
        // `|`, `&`, `;`, `(` and a backtick start another command.
        command = unit != 0x29;
        c.take(c.index + 1, TranscriptCodeTokenKind.operator);
        continue;
      }
      final word = c.text.substring(c.index, to);
      final assigned = c.match(_shellAssignment);
      if (assigned != null && assigned < to) {
        c
          ..take(assigned, TranscriptCodeTokenKind.name)
          ..take(
            c.text.indexOf('=', assigned) + 1,
            TranscriptCodeTokenKind.operator,
          )
          ..take(to, _valueKind(c.text.substring(c.index, to)));
        continue;
      }
      if (command) {
        final leads = _leading.contains(word) || word == 'do' || word == '!';
        final keyword =
            leads || _reserved.contains(word) || _keywords.contains(word);
        loop = word == 'for' || word == 'case' || word == 'select';
        command = leads || _wrappers.contains(word) || word == '{';
        c.take(
          to,
          keyword
              ? TranscriptCodeTokenKind.keyword
              : const {'{', '}', '[', '[[', ']'}.contains(word)
              ? TranscriptCodeTokenKind.operator
              : TranscriptCodeTokenKind.name,
        );
      } else if (loop && word == 'in') {
        loop = false;
        c.take(to, TranscriptCodeTokenKind.keyword);
      } else if (c.match(_shellOption) case final option?) {
        c
          ..take(option, TranscriptCodeTokenKind.type)
          ..take(to, TranscriptCodeTokenKind.plain);
      } else {
        c.take(to, _valueKind(word));
      }
    }
    return heredoc;
  }

  /// Takes the instruction this line starts with, and returns whether a
  /// command follows it.
  bool _instruction(_Cursor c) {
    c.take(c.skipSpace(c.index), TranscriptCodeTokenKind.plain);
    final to = c.done ? null : c.match(_shellWord);
    if (to == null) return false;
    final word = c.text.substring(c.index, to).toUpperCase();
    if (!_instructions.contains(word)) return false;
    c.take(to, TranscriptCodeTokenKind.keyword);
    return const {'RUN', 'CMD', 'ENTRYPOINT'}.contains(word);
  }

  static TranscriptCodeTokenKind _valueKind(String word) =>
      _wholeNumber.hasMatch(word)
      ? TranscriptCodeTokenKind.number
      : TranscriptCodeTokenKind.plain;
}

final _shell = _ShellLexer();
final _dockerfile = _ShellLexer(
  instructions:
      'ADD ARG CMD COPY ENTRYPOINT ENV EXPOSE FROM HEALTHCHECK LABEL '
      'MAINTAINER ONBUILD RUN SHELL STOPSIGNAL USER VOLUME WORKDIR',
);
final _makefile = _ShellLexer(
  keywords:
      'define else endef endif export ifdef ifeq ifndef ifneq include '
      '.PHONY:',
);

final _jsonNumber = RegExp(r'[+-]?(?:\d|\.\d)[\w.+-]*');

/// JSON and its relatives: comments, single quotes and bare keys included.
final class _JsonLexer extends _Lexer {
  const _JsonLexer();

  @override
  Object? line(_Cursor c, Object? state) {
    if (state is _Open && !state.take(c, c.index)) return state;
    while (!c.done) {
      final unit = c.unit;
      if (_isSpace(unit)) {
        c.take(c.skipSpace(c.index), TranscriptCodeTokenKind.plain);
      } else if (unit == 0x22 || unit == 0x27) {
        final open = unit == 0x22 ? _double : _single;
        final to = open.endFrom(c, c.index + 1);
        c.take(
          to < 0 ? c.end : to,
          to >= 0 && _isKey(c, to)
              ? TranscriptCodeTokenKind.name
              : TranscriptCodeTokenKind.string,
        );
      } else if (c.at('//')) {
        c.rest(TranscriptCodeTokenKind.comment);
      } else if (c.at('/*')) {
        if (!_cComment.take(c, c.index + 2)) return _cComment;
      } else if (c.match(_jsonNumber) case final to?) {
        c.take(to, TranscriptCodeTokenKind.number);
      } else if (_isWordStart(unit)) {
        var to = c.index + 1;
        while (to < c.end && _isWordPart(c.text.codeUnitAt(to))) {
          to++;
        }
        c.take(
          to,
          _isKey(c, to)
              ? TranscriptCodeTokenKind.name
              : _literalWords.contains(c.text.substring(c.index, to))
              ? TranscriptCodeTokenKind.literal
              : TranscriptCodeTokenKind.plain,
        );
      } else {
        c.take(
          c.index + 1,
          unit == 0x2c || _isOperator(unit)
              ? TranscriptCodeTokenKind.operator
              : TranscriptCodeTokenKind.plain,
        );
      }
    }
    return null;
  }

  static bool _isKey(_Cursor c, int to) => c.unitAt(c.skipSpace(to)) == 0x3a;
}

final _plainNumber = RegExp(
  r'^[+-]?(?:0x[\da-fA-F]+|0o[0-7]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)$',
);
final _plainDate = RegExp(r'^\d{4}-\d\d-\d\d(?:[Tt ][\d:.]+\S*)?$');

/// How a value written without quotes looks.
TranscriptCodeTokenKind _bareValueKind(String value) =>
    _plainNumber.hasMatch(value) || _plainDate.hasMatch(value)
    ? TranscriptCodeTokenKind.number
    : const {
        'true', 'false', 'null', 'none', 'yes', 'no', 'on', 'off', '~', //
      }.contains(value.toLowerCase())
    ? TranscriptCodeTokenKind.literal
    : TranscriptCodeTokenKind.plain;

final _yamlAnchor = RegExp(r'[&*][^\s,\[\]{}]+');
final _yamlTag = RegExp(r'![^\s,\[\]{}]*');
final _yamlBlock = RegExp(r'[|>][-+\d]*\s*(?:#.*)?$');

/// YAML. An `int` state is the column a block scalar has to be right of.
final class _YamlLexer extends _Lexer {
  const _YamlLexer();

  @override
  Object? line(_Cursor c, Object? state) {
    if (state is _Open) {
      return state.take(c, c.index) ? _nodes(c, 0, keyed: true) : state;
    }
    var column = c.skipSpace(0);
    if (state is int && (column >= c.end || column > state)) {
      c.rest(TranscriptCodeTokenKind.string);
      return state;
    }
    if (c.at('---') || c.at('...')) {
      c.take(3, TranscriptCodeTokenKind.operator);
    } else if (c.at('%')) {
      c.rest(TranscriptCodeTokenKind.keyword);
    }
    c.take(column, TranscriptCodeTokenKind.plain);
    while (!c.done &&
        (c.unit == 0x2d || c.unit == 0x3f) &&
        (c.index + 1 == c.end || _isSpace(c.unitAt(c.index + 1)))) {
      column = c.index;
      c
        ..take(c.index + 1, TranscriptCodeTokenKind.operator)
        ..take(c.skipSpace(c.index), TranscriptCodeTokenKind.plain);
    }
    return _nodes(c, column);
  }

  /// Reads the keys and values left on the line. [parent] is the column of
  /// the entry they belong to.
  Object? _nodes(_Cursor c, int parent, {bool keyed = false}) {
    var column = parent;
    var hasKey = keyed;
    var flow = 0;
    while (!c.done) {
      final unit = c.unit;
      if (_isSpace(unit)) {
        c.take(c.skipSpace(c.index), TranscriptCodeTokenKind.plain);
      } else if (unit == 0x23 && c.afterSpace) {
        c.rest(TranscriptCodeTokenKind.comment);
      } else if (unit == 0x22 || unit == 0x27) {
        final open = unit == 0x22 ? _double : _rawSingle;
        final to = open.endFrom(c, c.index + 1);
        if (to < 0) {
          c.rest(TranscriptCodeTokenKind.string);
          return open;
        }
        final key = _endsKey(c, c.skipSpace(to), flow);
        if (key && flow == 0) {
          column = c.index;
          hasKey = true;
        }
        c.take(
          to,
          key ? TranscriptCodeTokenKind.name : TranscriptCodeTokenKind.string,
        );
      } else if (c.match(_yamlAnchor) ?? c.match(_yamlTag) case final to?) {
        c.take(to, TranscriptCodeTokenKind.type);
      } else if (flow == 0 && c.match(_yamlBlock) != null) {
        final to = c.text.indexOf(RegExp(r'\s|$'), c.index);
        c.take(to, TranscriptCodeTokenKind.operator);
        final comment = c.find('#');
        if (comment >= 0) {
          c
            ..take(comment, TranscriptCodeTokenKind.plain)
            ..rest(TranscriptCodeTokenKind.comment);
        }
        c.rest(TranscriptCodeTokenKind.plain);
        return column;
      } else if (unit == 0x5b || unit == 0x7b) {
        flow++;
        c.take(c.index + 1, TranscriptCodeTokenKind.operator);
      } else if (unit == 0x5d || unit == 0x7d || unit == 0x2c) {
        if (unit != 0x2c && flow > 0) flow--;
        c.take(c.index + 1, TranscriptCodeTokenKind.operator);
      } else if (_endsKey(c, c.index, flow)) {
        c.take(c.index + 1, TranscriptCodeTokenKind.operator);
      } else {
        var to = c.index + 1;
        while (to < c.end) {
          final next = c.text.codeUnitAt(to);
          if ((!hasKey || flow > 0) && _endsKey(c, to, flow)) break;
          if (next == 0x23 && _isSpace(c.text.codeUnitAt(to - 1))) break;
          if (flow > 0 && ',[]{}'.codeUnits.contains(next)) break;
          to++;
        }
        final key = _endsKey(c, to, flow);
        while (to > c.index + 1 && _isSpace(c.text.codeUnitAt(to - 1))) {
          to--;
        }
        if (key && flow == 0) {
          column = c.index;
          hasKey = true;
        }
        c.take(
          to,
          key
              ? TranscriptCodeTokenKind.name
              : _bareValueKind(c.text.substring(c.index, to)),
        );
      }
    }
    return null;
  }

  static bool _endsKey(_Cursor c, int at, int flow) {
    if (c.unitAt(at) != 0x3a) return false;
    final next = c.unitAt(at + 1);
    return next == 0 ||
        _isSpace(next) ||
        (flow > 0 && ',[]{}"\''.codeUnits.contains(next));
  }
}

final _tomlSection = RegExp(
  r'''\s*\[{1,2}[\w\-."' ]+\]{1,2}(?=\s*(?:#.*)?$)''',
);
final _tomlWord = RegExp(r'[\w+.:-]+');

/// TOML.
final class _TomlLexer extends _Lexer {
  const _TomlLexer();

  @override
  Object? line(_Cursor c, Object? state) {
    if (state is _Open && !state.take(c, c.index)) return state;
    if (state == null) {
      if (c.match(_tomlSection) case final to?) {
        c.take(to, TranscriptCodeTokenKind.type);
      }
    }
    while (!c.done) {
      final unit = c.unit;
      if (_isSpace(unit)) {
        c.take(c.skipSpace(c.index), TranscriptCodeTokenKind.plain);
      } else if (unit == 0x23) {
        c.rest(TranscriptCodeTokenKind.comment);
      } else if (c.at('"""') || c.at("'''")) {
        final open = unit == 0x22
            ? _double3
            : const _Open("'''", TranscriptCodeTokenKind.string);
        if (!open.take(c, c.index + 3)) return open;
      } else if (unit == 0x22 || unit == 0x27) {
        final open = unit == 0x22 ? _double : _rawSingle;
        final to = open.endFrom(c, c.index + 1);
        c.take(
          to < 0 ? c.end : to,
          to >= 0 && _isKey(c, to)
              ? TranscriptCodeTokenKind.name
              : TranscriptCodeTokenKind.string,
        );
      } else if (c.match(_tomlWord) case final to?) {
        final word = c.text.substring(c.index, to);
        c.take(
          to,
          _isKey(c, to)
              ? TranscriptCodeTokenKind.name
              : const {'true', 'false', 'inf', 'nan'}.contains(word)
              ? TranscriptCodeTokenKind.literal
              : RegExp(r'^[+-]?\d').hasMatch(word)
              ? TranscriptCodeTokenKind.number
              : TranscriptCodeTokenKind.plain,
        );
      } else {
        c.take(
          c.index + 1,
          unit == 0x2c || _isOperator(unit)
              ? TranscriptCodeTokenKind.operator
              : TranscriptCodeTokenKind.plain,
        );
      }
    }
    return null;
  }

  static bool _isKey(_Cursor c, int to) => c.unitAt(c.skipSpace(to)) == 0x3d;
}

final _iniSection = RegExp(r'\[[^\]]*\](?=\s*(?:[#;].*)?$)');
final _iniComment = RegExp(r'\s[#;]');

/// INI, `.env`, `.properties`, ignore files and other `key = value` lines.
final class _IniLexer extends _Lexer {
  const _IniLexer();

  @override
  Object? line(_Cursor c, Object? state) {
    final start = c.skipSpace(c.index);
    c.take(start, TranscriptCodeTokenKind.plain);
    if (c.done) return null;
    if (c.unit == 0x23 || c.unit == 0x3b) {
      c.rest(TranscriptCodeTokenKind.comment);
      return null;
    }
    if (c.match(_iniSection) case final to?) {
      c.take(to, TranscriptCodeTokenKind.type);
      _value(c);
      return null;
    }
    if (c.at('export ')) c.take(c.index + 7, TranscriptCodeTokenKind.keyword);
    var mark = c.find('=');
    final colon = c.find(':');
    // A colon separates only at the start of a line: anywhere else it is part
    // of a value that carries on.
    if (start == 0 && colon >= 0 && (mark < 0 || colon < mark)) mark = colon;
    if (mark < 0) return null;
    var key = mark;
    while (key > c.index && _isSpace(c.text.codeUnitAt(key - 1))) {
      key--;
    }
    c
      ..take(key, TranscriptCodeTokenKind.name)
      ..take(mark, TranscriptCodeTokenKind.plain)
      ..take(mark + 1, TranscriptCodeTokenKind.operator);
    _value(c);
    return null;
  }

  static void _value(_Cursor c) {
    c.take(c.skipSpace(c.index), TranscriptCodeTokenKind.plain);
    if (c.done) return;
    if (c.unit == 0x22 || c.unit == 0x27) {
      (c.unit == 0x22 ? _double : _rawSingle).take(c, c.index + 1);
    }
    final comment = c.find(_iniComment, math.max(c.index - 1, 0));
    final end = comment < 0 ? c.end : comment;
    if (end > c.index) {
      final value = c.text.substring(c.index, end);
      c.take(end, _bareValueKind(value.trim()));
    }
    c.rest(
      comment < 0
          ? TranscriptCodeTokenKind.plain
          : TranscriptCodeTokenKind.comment,
    );
  }
}

/// What a markup line starts inside of.
final class _MarkupState {
  const _MarkupState({this.open, this.tag, this.embed, this.inner});

  final _Open? open;

  /// The element whose attributes are being read; empty for a closing tag.
  final String? tag;

  /// `script` or `style` while its body is being read, and the state there.
  final String? embed;
  final Object? inner;
}

final _markupTag = RegExp('<[/?!]?(?=[A-Za-z])');
final _markupText = RegExp('[<&]');
final _markupEntity = RegExp(r'&#?\w+;');
final _markupWord = RegExp(r'''[^\s=>/"'?]+''');
final _scriptEnd = RegExp('</script', caseSensitive: false);
final _styleEnd = RegExp('</style', caseSensitive: false);

/// HTML, XML and single-file components, with their scripts and styles.
final class _MarkupLexer extends _Lexer {
  const _MarkupLexer();

  static const _cdata = _Open(']]>', TranscriptCodeTokenKind.string);

  @override
  Object? line(_Cursor c, Object? state) {
    final from = state is _MarkupState ? state : const _MarkupState();
    var tag = from.tag;
    var embed = from.embed;
    var inner = from.inner;
    if (from.open case final open?) {
      if (!open.take(c, c.index)) return from;
    }
    while (!c.done) {
      if (embed != null) {
        final script = embed == 'script';
        final close = c.find(script ? _scriptEnd : _styleEnd);
        final end = c.end;
        if (close >= 0) c.end = close;
        inner = (script ? _script : const _CssLexer()).read(c, inner);
        c.end = end;
        if (close < 0) break;
        embed = null;
        inner = null;
      } else if (tag != null) {
        final open = _attribute(c);
        if (open != null) return _MarkupState(open: open, tag: tag);
        if (c.unitAt(c.index - 1) != 0x3e) continue;
        final last = c.unitAt(c.index - 2);
        final closed = last == 0x2f || last == 0x3f;
        if (!closed && (tag == 'script' || tag == 'style')) embed = tag;
        tag = null;
      } else {
        final next = c.find(_markupText);
        if (next < 0) {
          c.rest(TranscriptCodeTokenKind.plain);
          break;
        }
        c.take(next, TranscriptCodeTokenKind.plain);
        if (c.at('<!--')) {
          if (!_htmlComment.take(c, c.index + 4)) {
            return const _MarkupState(open: _htmlComment);
          }
        } else if (c.at('<![CDATA[')) {
          if (!_cdata.take(c, c.index + 9)) {
            return const _MarkupState(open: _cdata);
          }
        } else if (c.match(_markupTag) case final to?) {
          final opens = to == c.index + 1;
          c.take(to, TranscriptCodeTokenKind.operator);
          final name = c.match(_tagName) ?? c.end;
          tag = opens ? c.text.substring(c.index, name).toLowerCase() : '';
          c.take(name, TranscriptCodeTokenKind.keyword);
        } else if (c.match(_markupEntity) case final to?) {
          c.take(to, TranscriptCodeTokenKind.literal);
        } else {
          c.take(c.index + 1, TranscriptCodeTokenKind.plain);
        }
      }
    }
    return tag == null && embed == null
        ? null
        : _MarkupState(tag: tag, embed: embed, inner: inner);
  }

  /// Takes one part of a tag up to and including its `>`, and returns the
  /// value it opens when that goes on past this line.
  static _Open? _attribute(_Cursor c) {
    final unit = c.unit;
    if (_isSpace(unit)) {
      c.take(c.skipSpace(c.index), TranscriptCodeTokenKind.plain);
    } else if (unit == 0x22 || unit == 0x27) {
      final open = unit == 0x22 ? _rawDouble : _rawSingle;
      if (!open.take(c, c.index + 1)) return open;
    } else if (c.at('/>') || c.at('?>')) {
      c.take(c.index + 2, TranscriptCodeTokenKind.operator);
    } else if (c.match(_markupWord) case final to?) {
      c.take(
        to,
        c.unitAt(c.index - 1) == 0x3d
            ? TranscriptCodeTokenKind.string
            : TranscriptCodeTokenKind.name,
      );
    } else {
      c.take(c.index + 1, TranscriptCodeTokenKind.operator);
    }
    return null;
  }
}

/// Marks a style line that starts inside a property's value.
const Symbol _inValue = #value;

final _cssRule = RegExp(r'@[\w-]+');
final _cssColor = RegExp(r'#[\da-fA-F]{3,8}(?![\w-])');
final _cssSelector = RegExp(r'(?:[.#]|::?)-?[A-Za-z_][\w-]*');
final _cssImportant = RegExp('![a-z]+');
final _cssNumber = RegExp(r'[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[A-Za-z]+|%)?');
final _cssWord = RegExp(r'(?:--|\$|-)?[A-Za-z_][\w-]*');
final _cssDeclarationEnd = RegExp('[;{}]');

/// CSS and its preprocessors.
final class _CssLexer extends _Lexer {
  const _CssLexer({this.lineComments = false});

  /// Whether `//` starts a comment.
  final bool lineComments;

  @override
  Object? line(_Cursor c, Object? state) {
    if (state is _Open && !state.take(c, c.index)) return state;
    var value = state == _inValue;
    var rule = false;
    while (!c.done) {
      final unit = c.unit;
      if (_isSpace(unit)) {
        c.take(c.skipSpace(c.index), TranscriptCodeTokenKind.plain);
      } else if (c.at('/*')) {
        if (!_cComment.take(c, c.index + 2)) return _cComment;
      } else if (lineComments && c.at('//')) {
        c.rest(TranscriptCodeTokenKind.comment);
      } else if (unit == 0x22 || unit == 0x27) {
        (unit == 0x22 ? _double : _single).take(c, c.index + 1);
      } else if (unit == 0x3b || unit == 0x7b || unit == 0x7d) {
        value = false;
        rule = false;
        c.take(c.index + 1, TranscriptCodeTokenKind.operator);
      } else if (c.match(_cssRule) case final to?) {
        rule = true;
        c.take(to, TranscriptCodeTokenKind.keyword);
      } else if (value ? c.match(_cssColor) : null case final to?) {
        c.take(to, TranscriptCodeTokenKind.number);
      } else if (value || rule ? null : c.match(_cssSelector) case final to?) {
        c.take(to, TranscriptCodeTokenKind.type);
      } else if (c.match(_cssImportant) case final to?) {
        c.take(to, TranscriptCodeTokenKind.keyword);
      } else if (c.match(_cssNumber) case final to?) {
        c.take(to, TranscriptCodeTokenKind.number);
      } else if (c.match(_cssWord) case final to?) {
        final property = !value && !rule && _declares(c, to);
        final word = c.text.substring(c.index, to);
        final named =
            property ||
            c.unitAt(to) == 0x28 ||
            word.startsWith('--') ||
            word.startsWith(r'$');
        c.take(
          to,
          named
              ? TranscriptCodeTokenKind.name
              : value || rule
              ? TranscriptCodeTokenKind.plain
              : TranscriptCodeTokenKind.keyword,
        );
        if (property) {
          value = true;
          c.take(c.find(':') + 1, TranscriptCodeTokenKind.operator);
        }
      } else {
        c.take(
          c.index + 1,
          _isOperator(unit)
              ? TranscriptCodeTokenKind.operator
              : TranscriptCodeTokenKind.plain,
        );
      }
    }
    return value ? _inValue : null;
  }

  /// Whether the word ending at [to] is a property: `color: red`, but not
  /// `a:hover {` or a selector list that goes on.
  static bool _declares(_Cursor c, int to) {
    final colon = c.skipSpace(to);
    if (c.unitAt(colon) != 0x3a) return false;
    final end = c.find(_cssDeclarationEnd, colon);
    if (end >= 0) return c.unitAt(end) != 0x7b;
    return _isSpace(c.unitAt(colon + 1)) ||
        colon + 1 == c.end ||
        !c.text.trimRight().endsWith(',');
  }
}

/// What a Markdown line starts inside of. The top of a file has none, which
/// is what tells front matter from a rule.
final class _MarkdownState {
  const _MarkdownState({this.fence, this.lexer, this.inner, this.open});

  /// The mark that opened a fenced block, how its lines are read, and where
  /// that has got to.
  final String? fence;
  final _Lexer? lexer;
  final Object? inner;
  final _Open? open;
}

final _mdFence = RegExp(r'\s*(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$');
final _mdHeading = RegExp(r'\s{0,3}#{1,6}(?:\s|$)');
final _mdRule = RegExp(r'\s{0,3}([-*_])(?:\s*\1){2,}\s*$');
final _mdQuote = RegExp(r'\s*(?:>\s?)+');
final _mdItem = RegExp(r'\s*(?:[-*+]|\d{1,9}[.)])(?:\s+\[[ xX]\])?(?=\s)');
final _mdLink = RegExp(r'!?\[([^\[\]]*)\]\([^()]*\)');
final _mdUrl = RegExp(
  r'''https?://[^\s<>)\]]*[^\s<>)\].,;:!?'"]''',
);
final _mdTicks = RegExp('`+');
final _mdEmphasis = RegExp(r'\*\*|__|~~');

/// Markdown source, with front matter and fenced code in their own language.
final class _MarkdownLexer extends _Lexer {
  const _MarkdownLexer();

  @override
  Object? line(_Cursor c, Object? state) {
    if (state == null && c.text.trimRight() == '---') {
      c.rest(TranscriptCodeTokenKind.operator);
      return const _MarkdownState(fence: '---', lexer: _YamlLexer());
    }
    final from = state is _MarkdownState ? state : const _MarkdownState();
    if (from.fence case final fence?) {
      final text = c.text.trim();
      if (text.startsWith(fence) &&
          text.replaceAll(fence.substring(0, 1), '').isEmpty) {
        c.rest(TranscriptCodeTokenKind.operator);
        return const _MarkdownState();
      }
      final lexer = from.lexer;
      if (lexer == null) {
        c.rest(TranscriptCodeTokenKind.string);
        return from;
      }
      final inner = lexer.read(c, from.inner);
      return _MarkdownState(fence: fence, lexer: lexer, inner: inner);
    }
    if (from.open case final open?) {
      if (!open.take(c, c.index)) return from;
      return _inline(c);
    }
    final fence = _mdFence.matchAsPrefix(c.text);
    if (fence != null) {
      final language = fence[2]!;
      final mark = c.text.indexOf(fence[1]!) + fence[1]!.length;
      c
        ..take(mark, TranscriptCodeTokenKind.operator)
        ..take(
          c.skipSpace(mark) + language.length,
          TranscriptCodeTokenKind.type,
        )
        ..rest(TranscriptCodeTokenKind.plain);
      return _MarkdownState(fence: fence[1], lexer: _lexerFor(language));
    }
    if (c.match(_mdHeading) != null) {
      c.rest(TranscriptCodeTokenKind.keyword);
      return const _MarkdownState();
    }
    if (c.match(_mdRule) != null) {
      c.rest(TranscriptCodeTokenKind.operator);
      return const _MarkdownState();
    }
    if (c.match(_mdQuote) case final to?) {
      c.take(to, TranscriptCodeTokenKind.comment);
    }
    if (!c.done) {
      if (c.match(_mdItem) case final to?) {
        c.take(to, TranscriptCodeTokenKind.literal);
      }
    }
    return _inline(c);
  }

  static Object _inline(_Cursor c) {
    while (!c.done) {
      final unit = c.unit;
      if (unit == 0x60) {
        final ticks = c.match(_mdTicks)!;
        final mark = c.text.substring(c.index, ticks);
        final close = c.find(mark, ticks);
        c.take(
          close < 0 ? ticks : close + mark.length,
          close < 0
              ? TranscriptCodeTokenKind.plain
              : TranscriptCodeTokenKind.string,
        );
      } else if (c.at('<!--')) {
        if (!_htmlComment.take(c, c.index + 4)) {
          return const _MarkdownState(open: _htmlComment);
        }
      } else if (unit == 0x5c) {
        c.take(math.min(c.index + 2, c.end), TranscriptCodeTokenKind.plain);
      } else if (unit == 0x7c) {
        c.take(c.index + 1, TranscriptCodeTokenKind.operator);
      } else if (c.match(_mdEmphasis) case final to?) {
        c.take(to, TranscriptCodeTokenKind.operator);
      } else if (c.match(_mdLink) case final to?) {
        final label = c.text.indexOf('[', c.index) + 1;
        final target = c.text.indexOf('](', label) + 2;
        c
          ..take(label, TranscriptCodeTokenKind.operator)
          ..take(target - 2, TranscriptCodeTokenKind.name)
          ..take(target, TranscriptCodeTokenKind.operator)
          ..take(to - 1, TranscriptCodeTokenKind.string)
          ..take(to, TranscriptCodeTokenKind.operator);
      } else if (c.match(_mdUrl) case final to?) {
        c.take(to, TranscriptCodeTokenKind.name);
      } else {
        c.take(c.index + 1, TranscriptCodeTokenKind.plain);
      }
    }
    return const _MarkdownState();
  }
}

/// Unified diffs.
final class _DiffLexer extends _Lexer {
  const _DiffLexer();

  static const _headers = ['diff ', 'index ', '--- ', '+++ '];

  @override
  Object? line(_Cursor c, Object? state) {
    c.rest(
      _headers.any(c.at)
          ? TranscriptCodeTokenKind.comment
          : c.at('@@')
          ? TranscriptCodeTokenKind.type
          : c.at('+')
          ? TranscriptCodeTokenKind.added
          : c.at('-')
          ? TranscriptCodeTokenKind.removed
          : TranscriptCodeTokenKind.plain,
    );
    return null;
  }
}
