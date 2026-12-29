import { memo, useMemo, type ReactNode } from 'react';

// Colors source by its spelling alone. It never runs, parses or changes the
// text: an unknown language and anything past the limits stay plain.
const maxCharacters = 128 * 1024;
const maxTokens = 8192;

type Kind = 'keyword' | 'name' | 'type' | 'string' | 'number' | 'comment' | 'literal' | 'added' | 'removed';
type Grammar = { pattern: RegExp; keywords?: Set<string>; anyCase?: boolean };

const list = (words: string) => new Set(words.split(' '));
const literals = list('true false null undefined None True False nil NULL TRUE FALSE nullptr NaN Infinity');
const string = String.raw`"(?:\\[^]|[^"\\\n])*"?|'(?:\\[^]|[^'\\\n])*'?`;
const template = '|`(?:\\\\[^]|[^`\\\\])*`?';
const slashes = String.raw`\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)`;
const hash = String.raw`(?<=^|\s)#[^\n]*`;
const number = String.raw`\b(?:0[xXbBoO][\da-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)\w*`;
const word = String.raw`@?[A-Za-z_$][\w$]*`;

function code(keywords: string, comment = slashes, strings = string, options = '') {
  return { keywords: list(keywords), anyCase: options.includes('i'),
    pattern: RegExp(`(?<comment>${comment})|(?<string>${strings})|(?<number>${number})|(?<word>${word})`, 'gm') };
}
const curly = 'if else for while do switch case default break continue return try catch finally throw new class interface enum extends ' +
  'implements static public private protected abstract final const import package void this super instanceof ';
const script = code(curly + 'let var function async await yield of in typeof delete export from as type readonly declare namespace ' +
  'satisfies keyof get set override undefined debugger with', slashes, string + template);
const python = code('and as assert async await break class continue def del elif else except finally for from global if import in is ' +
  'lambda match nonlocal not or pass raise return try while with yield case self', hash, `"""[^]*?(?:"""|$)|'''[^]*?(?:'''|$)|` + string);
const shell = code('if then else elif fi for while until do done case esac in function return local export readonly declare set unset ' +
  'source exit trap shift break continue exec eval', hash, string + template);
const native = code(curly + 'struct union typedef sizeof auto extern inline namespace template typename using virtual operator delete ' +
  'override constexpr goto register volatile unsigned signed int char long short float double bool include define ifdef ifndef endif');
const other = code(curly + 'val var fun when object companion data sealed suspend open internal override lateinit by in is as ' +
  'func let guard struct protocol extension init deinit where defer some any throws rethrows inout mutating ' +
  'using namespace async await get set out ref params record partial virtual late required with mixin factory on show hide ' +
  'part export library covariant function foreach endif require include echo use trait def boolean int long double float char byte short string', slashes, string);
const markup: Grammar = { pattern: /(?<comment><!--[^]*?(?:-->|$))|(?<keyword><\/?[A-Za-z][\w:.-]*|\/?>)|(?<name>\s[\w:@.-]+(?==))|(?<string>(?<==)(?:"[^"]*"|'[^']*'))/g };
const settings: Grammar = { pattern: /(?<comment>(?<=^|\s)[#;][^\n]*)|(?<type>^\s*\[{1,2}[^\]\n]*\]{1,2})|(?<name>^[ \t]*(?:- )?[\w."'/ -]+?(?=\s*[:=]))|(?<string>"(?:\\.|[^"\\\n])*"?|'[^'\n]*'?)|(?<number>\b\d[\d._]*\b)|(?<literal>\b(?:true|false|null|yes|no|on|off)\b)/gm };
const grammars: Record<string, Grammar> = {
  script, python, shell, native, other, markup, settings,
  json: { pattern: /(?<comment>\/\/[^\n]*|\/\*[^]*?\*\/)|(?<name>"(?:\\.|[^"\\\n])*"(?=\s*:))|(?<string>"(?:\\.|[^"\\\n])*"?)|(?<number>-?\b\d[\d.eE+-]*)|(?<literal>\b(?:true|false|null)\b)/g },
  css: { pattern: /(?<comment>\/\*[^]*?(?:\*\/|$)|(?<=^|\s)\/\/[^\n]*)|(?<string>"[^"\n]*"?|'[^'\n]*'?)|(?<keyword>@[\w-]+|![a-z]+)|(?<name>[\w-]+(?=\s*:[^:{}\n]*[;}\n]))|(?<number>#[\da-fA-F]{3,8}\b|-?\b\d[\d.]*[a-z%]*)|(?<type>[.#][\w-]+)/gm },
  diff: { pattern: /(?<type>^(?:diff|index|---|\+\+\+|@@)[^\n]*)|(?<added>^\+[^\n]*)|(?<removed>^-[^\n]*)/gm },
  markdown: { pattern: /(?<keyword>^#{1,6} [^\n]*)|(?<string>`{3}[^]*?(?:`{3}|$)|`[^`\n]+`)|(?<name>\[[^\]\n]*\]\([^)\n]*\))|(?<type>^\s*(?:[-*+]|\d+\.)(?= ))|(?<comment>^>[^\n]*|<!--[^]*?-->)/gm },
  go: code('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return ' +
    'select struct switch type var string int bool byte rune error any float64 int64', slashes, string + '|`[^`]*`?'),
  rust: code('as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return ' +
    'self Self static struct super trait type unsafe use where while', slashes, String.raw`"(?:\\[^]|[^"\\])*"?|'(?:\\[^']+|[^'\\\n])'`),
  sql: code('select from where insert into update delete set values create table index view drop alter add join left right inner outer full ' +
    'on as and or not in is null like between group by order having limit offset union all distinct case when then else end exists primary ' +
    'key foreign references default unique with recursive returning begin commit rollback', String.raw`--[^\n]*|\/\*[^]*?(?:\*\/|$)`, string, 'i'),
  ruby: code('begin break case class def do else elsif end ensure for if in module next nil not or and redo rescue retry return self super ' +
    'then undef unless until when while yield require attr_reader attr_accessor local function repeat', hash + String.raw`|--[^\n]*`),
};
const labels: Record<string, string> = {};
for (const [grammar, names] of Object.entries({
  script: 'js javascript mjs cjs ts mts cts typescript jsx tsx', python: 'py python python3', json: 'json jsonc json5 jsonl ndjson arb',
  shell: 'sh bash shell zsh fish ksh console shellsession shell-session dockerfile docker containerfile makefile make ps1 powershell pwsh',
  native: 'c h cc cpp c++ cxx hpp objc objective-c', other: 'dart java kt kts kotlin swift scala groovy gradle cs csharp c# php proto protobuf graphql gql',
  settings: 'yaml yml toml ini conf cfg properties env dotenv hcl tf terraform', markup: 'html htm xhtml xml svg vue svelte',
  css: 'css scss sass less', diff: 'diff patch', markdown: 'md markdown mdx', go: 'go golang', rust: 'rs rust',
  sql: 'sql sqlite mysql postgresql postgres', ruby: 'rb ruby lua',
})) for (const name of names.split(' ')) labels[name] = grammar;

export function languageOf(path: string) {
  const name = path.split(/[\\/]/).pop()!.toLowerCase();
  return name.includes('.') ? name.split('.').pop()! : name;
}

// Index delimiters lazily. A jump can cross thousands of lines without
// tokenizing their contents or keeping a copy of the highlighted document.
export function multiline(text: string, language: string) {
  const grammar = labels[language];
  const pattern = grammar === 'python' ? /#[^\n]*|"{3}|'{3}|"|'/g :
    grammar === 'markup' ? /<!--/g :
    grammar === 'markdown' ? /```|<!--/g :
    grammar === 'shell' ? /#[^\n]*|["'`]/g :
    grammar && ['script', 'other', 'native', 'go', 'rust', 'json', 'css', 'sql'].includes(grammar) ?
      /\/\/[^\n]*|\/\*|["'`]/g : undefined;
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
      if (prefix.startsWith('#') || prefix.startsWith('//')) continue;
      const close = prefix === '/*' ? '*/' : prefix === '<!--' ? '-->' : prefix;
      const single = prefix.length === 1 && prefix !== '`' && grammar !== 'shell' && !(grammar === 'rust' && prefix === '"');
      if (single) {
        while (scanned < text.length) {
          const c = text[scanned++];
          if (c === '\n' || c === close) break;
          if (c === '\\') scanned++;
        }
        continue;
      }
      let end = text.indexOf(close, scanned);
      while (end > 0 && close.length === 1 && text[end - 1] === '\\' && text[end - 2] !== '\\') end = text.indexOf(close, end + 1);
      scanned = end < 0 ? text.length : end + close.length;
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
  const label = labels[language.toLowerCase()];
  if (!Object.hasOwn(labels, language.toLowerCase()) || !label || text.length > maxCharacters) return text;
  if (prefix) text = prefix + text;
  const { pattern, keywords, anyCase } = grammars[label]!;
  const out: ReactNode[] = [];
  let end = prefix.length;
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
    if (!value || out.length > maxTokens * 2) continue;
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
    <Code text={text} language={languageOf(path)}/></pre>;
}
