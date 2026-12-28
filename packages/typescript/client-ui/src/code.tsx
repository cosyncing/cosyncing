import { memo, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';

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
export function highlight(text: string, language = ''): ReactNode {
  const label = labels[language.toLowerCase()];
  if (!label || text.length > maxCharacters) return text;
  const { pattern, keywords, anyCase } = grammars[label]!;
  const out: ReactNode[] = [];
  let end = 0;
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
    out.push(<span key={match.index} className={'syntax-' + kind}>{value}</span>);
    end = match.index + value.length;
  }
  out.push(text.slice(end));
  return out;
}

export const Code = memo(function Code({ text, language }: { text: string; language?: string }) {
  return <code>{useMemo(() => highlight(text, language), [text, language])}</code>;
});

// One text column beside one number column keeps a long file cheap to draw,
// and copying the source leaves the numbers behind.
export function Source({ text, path, line, start = 1 }: { text: string; path: string; line?: number; start?: number }) {
  const count = useMemo(() => text.split('\n').length - (text.endsWith('\n') ? 1 : 0) || 1, [text]);
  const mark = useRef<HTMLElement>(null);
  useLayoutEffect(() => { mark.current?.scrollIntoView({ block: 'center' }); }, [line, text]);
  return <pre className="source"><span aria-hidden className="lines">{Array.from({ length: count }, (_, i) => i + start).join('\n')}</span>
    <span className="listing">{line && line <= count ? <mark ref={mark} aria-hidden style={{ top: (line - 1) + 'lh' }}/> : null}
      <Code text={text} language={languageOf(path)}/></span></pre>;
}
