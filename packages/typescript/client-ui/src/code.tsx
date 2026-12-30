import { memo, useMemo, type ReactNode } from 'react';

// Colors source by its spelling alone. It never runs, parses or changes the
// text: an unknown language and anything past the limits stay plain.
const maxCharacters = 128 * 1024;
const maxTokens = 8192;

type Kind = 'keyword' | 'name' | 'type' | 'string' | 'number' | 'comment' | 'literal' | 'added' | 'removed';
type Grammar = { pattern: RegExp; keywords?: Set<string>; anyCase?: boolean };

const list = (words: string) => new Set(words.split(' '));
const literals = list('true false null undefined None True False nil NULL TRUE FALSE nullptr NaN Infinity');
const quoted = String.raw`"(?:\\[^]|[^"\\\n])*"?`;
const string = quoted + String.raw`|'(?:\\[^]|[^'\\\n])*'?`;
const longQuote = String.raw`"(?:\\[^]|[^"\\])*"?`;
const template = '|`(?:\\\\[^]|[^`\\\\])*`?';
const block = String.raw`\/\*[^]*?(?:\*\/|$)`;
const slashes = String.raw`\/\/[^\n]*|` + block;
const hash = String.raw`(?<=^|\s)#[^\n]*`;
const triple = `"""[^]*?(?:"""|$)|'''[^]*?(?:'''|$)|` + string;
const number = String.raw`\b(?:0[xXbBoO][\da-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)\w*`;
const word = String.raw`@?[A-Za-z_$][\w$]*`;

function code(keywords: string, comment = slashes, strings = string, options = ''): Grammar {
  return { keywords: list(keywords), anyCase: options.includes('i'),
    pattern: RegExp(`(?<comment>${comment})|(?<string>${strings})|(?<number>${number})|(?<word>${word})`, 'g' + options) };
}
const curly = 'if else for while do switch case default break continue return try catch finally throw new class interface enum extends ' +
  'implements static public private protected abstract final const import package void this super instanceof ';
const script = code(curly + 'let var function async await yield of in typeof delete export from as type readonly declare namespace ' +
  'satisfies keyof get set override undefined debugger with', slashes, string + template);
const python = code('and as assert async await break class continue def del elif else except finally for from global if import in is ' +
  'lambda match nonlocal not or pass raise return try while with yield case self', hash, triple);
const shell = code('if then else elif fi for while until do done case esac in function return local export readonly declare set unset ' +
  'source exit trap shift break continue exec eval FROM RUN COPY ADD CMD ENTRYPOINT WORKDIR ARG ENV', hash, longQuote + `|'[^']*'?` + template);
const native = code(curly + 'struct union typedef sizeof auto extern inline namespace template typename using virtual operator delete ' +
  'override constexpr goto register volatile unsigned signed int char long short float double bool include define ifdef ifndef endif');
const other = code(curly + 'val var fun when object companion data sealed suspend open internal override lateinit by in is as ' +
  'func let guard struct protocol extension init deinit where defer some any throws rethrows inout mutating ' +
  'using namespace async await get set out ref params record partial virtual late required with mixin factory on show hide ' +
  'part export library covariant function foreach endif require include echo use trait def boolean int long double float char byte short string ' +
  'fn pub mut contract model shader');
const markup: Grammar = { pattern: /(?<comment><!--[^]*?(?:-->|$))|(?<keyword><\/?[A-Za-z][\w:.-]*|\/?>)|(?<name>\s[\w:@.-]+(?==))|(?<string>(?<==)(?:"[^"]*"|'[^']*'))/g };
const settings: Grammar = { pattern: /(?<comment>(?<=^|\s)[#;][^\n]*)|(?<type>^[ \t]*\[{1,2}[^\]\n]*\]{1,2})|(?<name>^[ \t]*(?:- )?[\w."'/\-][\w."'/ \t-]*(?=[:=]))|(?<string>"(?:\\.|[^"\\\n])*"?|'[^'\n]*'?)|(?<number>\b\d[\d._]*\b)|(?<literal>\b(?:true|false|null|yes|no|on|off)\b)/gm };
const grammars: Record<string, Grammar> = {
  script, python, shell, native, other, markup, settings,
  json: { pattern: /(?<comment>\/\/[^\n]*|\/\*[^]*?(?:\*\/|$))|(?<name>"(?:\\.|[^"\\\n])*"(?=\s*:))|(?<string>"(?:\\.|[^"\\\n])*"?)|(?<number>-?\b\d[\d.eE+-]*)|(?<literal>\b(?:true|false|null)\b)/g },
  css: { pattern: /(?<comment>\/\*[^]*?(?:\*\/|(?![^]))|(?<=^|\s)\/\/[^\n]*)|(?<string>"[^"\n]*"?|'[^'\n]*'?)|(?<keyword>@[\w-]+|![a-z]+)|(?<name>(?<![\w-])[\w-]+(?=\s*:[^:{}\n]*[;}\n]))|(?<number>#[\da-fA-F]{3,8}\b|-?\b\d[\d.]*[a-z%]*)|(?<type>[.#][\w-]+)/gm },
  diff: { pattern: /(?<type>^(?:diff|index|---|\+\+\+|@@)[^\n]*)|(?<added>^\+[^\n]*)|(?<removed>^-[^\n]*)/gm },
  markdown: { pattern: /(?<keyword>^#{1,6} [^\n]*)|(?<string>`{3}[^]*?(?:`{3}|$)|`[^`\n]+`)|(?<name>\[[^\]\n]*\]\([^)\n]*\))|(?<type>^\s*(?:[-*+]|\d+\.)(?= ))|(?<comment>^>[^\n]*|<!--[^]*?-->)/gm },
  go: code('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return ' +
    'select struct switch type var string int bool byte rune error any float64 int64 module require replace exclude', slashes, string + '|`[^`]*`?'),
  rust: code('as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return ' +
    'self Self static struct super trait type unsafe use where while', slashes, longQuote + String.raw`|'(?:\\[^']+|[^'\\\n])'`),
  sql: code('select from where insert into update delete set values create table index view drop alter add join left right inner outer full ' +
    'on as and or not in is null like between group by order having limit offset union all distinct case when then else end exists primary ' +
    'key foreign references default unique with recursive returning begin commit rollback', String.raw`--[^\n]*|` + block, string, 'i'),
  ruby: code('begin break case class def do else elsif end ensure for if in module next nil not or and redo rescue retry return self super ' +
    'then undef unless until when while yield require attr_reader attr_accessor function sub my our use package foreach proc', hash),
  lua: code('and break do else elseif end for function goto if in local nil not or repeat return then until while',
    String.raw`--\[\[[^]*?(?:\]\]|$)|--[^\n]*`, String.raw`\[\[[^]*?(?:\]\]|$)|` + string),
  haskell: code('case class data deriving do else if import in instance let module newtype of then type where',
    String.raw`--[^\n]*|\{-[^]*?(?:-\}|$)`, quoted + String.raw`|'(?:\\[^]|[^'\\\n])'`),
  lisp: code('and begin cond def defn defun defvar define defmacro do fn if lambda let loop nil not or progn quote setq when',
    String.raw`;[^\n]*|#\|[^]*?(?:\|#|$)`, longQuote),
  latex: { pattern: /(?<comment>%[^\n]*)|(?<keyword>\\(?:[a-zA-Z@]+|.)|@\w+)|(?<number>\b\d+)/g },
  percent: code('after begin break case catch continue else elseif end for fun function global if module of otherwise receive return switch try while',
    String.raw`%\{[^]*?(?:%\}|$)|%[^\n]*`),
  vim: code('let set call if else elseif endif for endfor function endfunction return autocmd map source',
    String.raw`^[ \t]*"[^\n]*|(?<=\s)"[^"\n]*$`, String.raw`'[^'\n]*'?|` + quoted, 'im'),
  batch: code('call cd do echo else endlocal errorlevel exist exit for goto if in not off on pause set setlocal shift start',
    String.raw`^[ \t]*@?(?:rem\b|::)[^\n]*`, quoted, 'im'),
  vb: code('as class dim else end for function if imports module new next private public return sub then while',
    String.raw`'[^\n]*|\brem\b[^\n]*`, quoted, 'i'),
  fortran: code('call contains do else end function if implicit integer module none program real return subroutine then use while', String.raw`![^\n]*`, string, 'i'),
  asm: code('add call cmp jmp jne lea mov pop push ret sub xor', String.raw`[;#][^\n]*|` + slashes, string, 'i'),
  fsharp: code('and do else false for fun function if in let match member module namespace of open rec return then true type with yield',
    String.raw`\/\/[^\n]*|\(\*[^]*?(?:\*\)|$)`, triple),
  verilog: code('always always_ff always_comb assign begin case else end endcase endmodule for if input logic module output parameter reg wire',
    slashes, quoted),
  cmake: code('add_executable add_library else elseif endif endforeach endfunction find_package foreach function if include message project set',
    String.raw`#\[\[[^]*?(?:\]\]|$)|#[^\n]*`, String.raw`\[\[[^]*?(?:\]\]|$)|` + longQuote, 'i'),
  julia: code('begin break catch const continue do else elseif end export for function if import in let macro module return struct try using while',
    String.raw`#=[^]*?(?:=#|$)|#[^\n]*`, triple + template),
  nim: code('case const do elif else end for if import in let of proc return template type var when while yield',
    String.raw`#\[[^]*?(?:\]#|$)|#[^\n]*`, triple),
  nix: code('assert else if in inherit let or rec then with', hash + '|' + block, String.raw`''[^]*?(?:''|$)|` + longQuote),
  jsonnet: code('assert else error for function if import in local self super then', hash + '|' + slashes, String.raw`\|{3}[^]*?(?:\|{3}|$)|` + string),
};
const labels: Record<string, string> = Object.create(null);
for (const [grammar, names] of Object.entries({
  script: 'js javascript mjs cjs ts mts cts typescript jsx tsx',
  python: 'py python python3 pyi pyw pyx cython gd gdscript bzl bazel star starlark ex exs elixir graphql gql graphqls',
  json: 'json jsonc json5 jsonl ndjson arb geojson topojson webmanifest code-workspace map har bun.lock .eslintrc .prettierrc .babelrc',
  shell: 'sh bash shell zsh fish ksh dash console shellsession shell-session ' +
    'dockerfile docker containerfile makefile gnumakefile make mk justfile just ps1 powershell pwsh .bashrc .zshrc .profile awk tcl',
  native: 'c h cc cpp c++ cxx hpp objc objective-c mm cu cuh cuda glsl metal',
  other: 'dart java kt kts kotlin swift scala groovy gradle jenkinsfile cs csx csharp c# php proto protobuf zig wgsl sol solidity prisma',
  settings: 'yaml yml toml ini conf cfg properties env dotenv hcl tf terraform tfvars service timer desktop sln ' +
    '.env .gitignore .dockerignore .npmrc .editorconfig .gitconfig cargo.lock yarn.lock poetry.lock',
  markup: 'html htm xhtml xml svg vue svelte astro csproj plist xaml ejs hbs handlebars jinja jinja2 j2 twig',
  css: 'css scss sass less postcss pcss', diff: 'diff patch', markdown: 'md markdown mdx', go: 'go golang go.mod', rust: 'rs rust',
  sql: 'sql sqlite mysql postgresql postgres vhd vhdl', ruby: 'rb ruby gemfile rakefile podfile vagrantfile r rscript perl pm',
  latex: 'latex tex bib bibtex sty', haskell: 'hs haskell', lua: 'lua', lisp: 'lisp el elisp clj clojure',
  percent: 'matlab erl erlang prolog', batch: 'bat cmd batch', vb: 'vb vbnet', vim: 'vim vimscript',
  cmake: 'cmake cmakelists.txt', julia: 'jl julia', verilog: 'verilog sv systemverilog', fsharp: 'fs fsharp f#',
  fortran: 'f90 fortran', asm: 'asm s assembly', nim: 'nim', nix: 'nix', jsonnet: 'jsonnet',
})) for (const name of names.split(' ')) labels[name] = grammar;

function interpreter(text: string) {
  if (!text.startsWith('#!')) return '';
  const args = text.slice(2, 258).split(/[\r\n]/, 1)[0]!.trim().split(/\s+/);
  const command = args[0]!.split('/').pop();
  const program = command === 'env' ? args.slice(1).find(arg => !arg.startsWith('-') && !arg.includes('=')) : command;
  const name = program?.split('/').pop()?.toLowerCase().replace(/[\d.]+$/, '') ?? '';
  if (['node', 'nodejs', 'bun', 'deno'].includes(name)) return 'js';
  return ['sh', 'bash', 'dash', 'zsh', 'fish', 'ksh', 'pwsh', 'python', 'ruby', 'perl', 'rscript', 'lua', 'julia', 'awk', 'php'].includes(name) ? name : '';
}

export function languageOf(path: string, text = '') {
  const file = path.split(/[\\/]/).pop()!;
  const name = file.toLowerCase();
  if (file === 'BUILD' || file === 'WORKSPACE') return 'starlark';
  if (labels[name]) return name;
  if (name.startsWith('.env.')) return '.env';
  if (name.startsWith('dockerfile.')) return 'dockerfile';
  if (name.startsWith('containerfile.')) return 'containerfile';
  if (!name.includes('.')) return interpreter(text);
  const base = name.replace(/\.(?:example|sample|template|dist|in)$/, '');
  if (labels[base]) return base;
  const ext = base.slice(base.lastIndexOf('.') + 1);
  return labels[ext] ? ext : ambiguous(ext, text);
}

// Only guess an ambiguous extension or fence when the opening lines give a clue.
function ambiguous(ext: string, text: string) {
  if (ext !== 'm' && ext !== 'v' && ext !== 'pl') return '';
  const head = text.slice(0, 2048);
  if (ext === 'm') return /#(?:import|include)\b|@(?:interface|implementation|end)\b/.test(head) ? 'objc' :
    /^[ \t]*(?:%|function\b|classdef\b|end\b)|;[ \t]*%/m.test(head) ? 'matlab' : '';
  if (ext === 'v') return /\b(?:module|endmodule|always|assign|wire)\b/.test(head) ? 'verilog' : '';
  return /:-|^[ \t]*%/m.test(head) ? 'prolog' : /\b(?:use|my|sub|perl|print)\b|\$\w/.test(head) ? 'perl' : '';
}

// Scan delimiters lazily, without running a token pattern on the entire file.
// Line comments and short quotes can hide the start of a multiline span.
const slashDelimiters = /\/\/[^\n]*|\/\*|["']/g;
const delimiters: Record<string, RegExp> = {
  script: /\/\/[^\n]*|\/\*|["'`]/g, go: /\/\/[^\n]*|\/\*|["'`]/g,
  other: slashDelimiters, native: slashDelimiters, rust: slashDelimiters, css: slashDelimiters,
  json: /\/\/[^\n]*|\/\*|"/g, verilog: /\/\/[^\n]*|\/\*|"/g, sql: /--[^\n]*|\/\*|["']/g,
  python: /#[^\n]*|"{3}|'{3}|["']/g, shell: /#[^\n]*|["'`]/g, markup: /<!--/g, markdown: /```|<!--/g,
  lua: /--\[\[|--[^\n]*|\[\[|["']/g, haskell: /--[^\n]*|\{-|"/g, lisp: /;[^\n]*|#\||"/g,
  percent: /%\{|%[^\n]*|["']/g, asm: /(?:[;#]|\/\/)[^\n]*|\/\*|["']/g,
  fsharp: /\/\/[^\n]*|\(\*|"{3}|'{3}|["']/g, cmake: /#\[\[|#[^\n]*|\[\[|"/g,
  julia: /#=|#[^\n]*|"{3}|'{3}|["'`]/g, nim: /#\[|#[^\n]*|"{3}|'{3}|["']/g,
  nix: /#[^\n]*|\/\*|''|"/g, jsonnet: /(?:#|\/\/)[^\n]*|\/\*|\|{3}|["']/g,
};
const closing: Record<string, string> = {
  '/*': '*/', '<!--': '-->', '```': '```', '"""': '"""', "'''": "'''", "''": "''", '|||': '|||',
  '--[[': ']]', '#[[': ']]', '[[': ']]', '{-': '-}', '#|': '|#', '%{': '%}', '(*': '*)', '#=': '=#', '#[': ']#',
};

export function multiline(text: string, language: string) {
  const grammar = labels[language.toLowerCase()]!;
  const pattern = delimiters[grammar];
  const spans: { from: number; to: number; prefix: string }[] = [];
  let scanned = 0;
  return (offset: number) => {
    if (!pattern) return '';
    while (scanned < offset) {
      pattern.lastIndex = scanned;
      const match = pattern.exec(text);
      if (!match) { scanned = text.length; break; }
      const prefix = match[0];
      scanned = pattern.lastIndex;
      if (prefix === '"' || prefix === "'" || prefix === '`') {
        const multi = prefix === '`' || grammar === 'shell' ||
          prefix === '"' && ['rust', 'lisp', 'cmake', 'nix'].includes(grammar);
        while (scanned < text.length) {
          const c = text[scanned++];
          if (c === prefix || !multi && c === '\n') break;
          if (c === '\\' && !(grammar === 'shell' && prefix === "'")) scanned++;
        }
        if (!multi) continue;
      } else {
        const close = closing[prefix];
        if (!close) continue;
        const end = text.indexOf(close, scanned);
        scanned = end < 0 ? text.length : end + close.length;
      }
      if (text.slice(match.index, scanned).includes('\n')) spans.push({ from: match.index, to: scanned, prefix });
    }
    let low = 0, high = spans.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (spans[mid]!.to <= offset) low = mid + 1;
      else high = mid;
    }
    const span = spans[low];
    return span && span.from < offset ? span.prefix : '';
  };
}

export function highlight(text: string, language = '', prefix = ''): ReactNode {
  if (text.length > maxCharacters) return text;
  const name = language.toLowerCase();
  const label = labels[name] ?? labels[ambiguous(name, text)];
  if (!label) return text;
  if (prefix) text = prefix + text;
  const { pattern, keywords, anyCase } = grammars[label]!;
  const out: ReactNode[] = [];
  let end = prefix.length, tokens = 0;
  for (const match of text.matchAll(pattern)) {
    const value = match[0];
    let [kind] = Object.entries(match.groups!).find(([, part]) => part !== undefined) as [Kind | 'word', string];
    if (kind === 'word') {
      const next = text[match.index + value.length];
      if (keywords!.has(anyCase ? value.toLowerCase() : value) && text[match.index - 1] !== '.') kind = 'keyword';
      else if (literals.has(value)) kind = 'literal';
      else if (value[0] === '@' || /^[A-Z]\w*[a-z]/.test(value)) kind = 'type';
      else if (next === '(') kind = 'name';
      else continue;
    }
    if (++tokens > maxTokens) break;
    if (match.index > end) out.push(text.slice(end, match.index));
    out.push(<span key={match.index} className={'syntax-' + kind}>{prefix && !match.index ? value.slice(prefix.length) : value}</span>);
    end = match.index + value.length;
  }
  out.push(text.slice(end));
  return out;
}

export const Code = memo(function Code({ text, language, prefix }: { text: string; language?: string; prefix?: string }) {
  return <code>{useMemo(() => highlight(text, language, prefix), [text, language, prefix])}</code>;
});

export function Excerpt({ text, path, start = 1 }: { text: string; path: string; start?: number }) {
  const count = useMemo(() => text.split('\n').length - (text.endsWith('\n') ? 1 : 0) || 1, [text]);
  return <pre className="source"><span aria-hidden className="lines">{Array.from({ length: count }, (_, i) => i + start).join('\n')}</span>
    <Code text={text} language={languageOf(path, start === 1 ? text : '')}/></pre>;
}
