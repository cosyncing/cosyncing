// The samples are source text, kept on lines as long as they need.
// ignore_for_file: lines_longer_than_80_chars
import 'dart:math' as math;

import 'package:cosyncing_client/src/features/sessions/artifacts/file_renderers.dart';
import 'package:cosyncing_client/src/features/sessions/renderers/transcript_code_highlighter.dart';
import 'package:flutter_test/flutter_test.dart';

/// The styled runs of [source] line by line, without plain text and
/// operators: `keyword:if name:run`.
String _read(String language, String source) {
  final lines = source.split('\n');
  final highlighter = TranscriptCodeLineHighlighter(lines, language: language);
  return [
    for (var i = 0; i < lines.length; i++)
      [
        for (final token in highlighter.tokensFor(i))
          if (token.kind != TranscriptCodeTokenKind.plain &&
              token.kind != TranscriptCodeTokenKind.operator)
            '${token.kind.name}:${token.text.trim()}',
      ].join(' '),
  ].join('\n');
}

/// Per language: a sample, and the runs it is read as.
const _samples = <String, (String, String)>{
  'json': (
    r'''
{
  "a": "x: y", "b\"c" : [-1.5e3, true, null],
  // note
  bare: 1 }''',
    r'''

name:"a" string:"x: y" name:"b\"c" number:-1.5e3 literal:true literal:null
comment:// note
name:bare number:1''',
  ),
  'jsonl': (
    '''
{"id":1}
{"id":2}''',
    '''
name:"id" number:1
name:"id" number:2''',
  ),
  'yaml': (
    '''
on: # why
  - name: Build it, fast: now
    run: |
      if true: 1

      # not a comment
    env: { A: 1, "b": no }
    url: http://x/#y 'z'
    <<: *base
    "quoted key": 2026-12-26''',
    '''
name:on comment:# why
name:name
name:run
string:if true: 1

string:# not a comment
name:env name:A number:1 name:"b" literal:no
name:url
name:<< type:*base
name:"quoted key" number:2026-12-26''',
  ),
  'toml': (
    '''
[tool."x y"] # t
a.b = 1_000
list = [
  "one", { k = true },
]
text = """
key = 1
"""
day = 2026-12-26''',
    '''
type:[tool."x y"] comment:# t
name:a.b number:1_000
name:list
string:"one" name:k literal:true

name:text string:"""
string:key = 1
string:"""
name:day number:2026-12-26''',
  ),
  'ini': (
    '''
[a "b"]
host = x=y ; why
on = yes
export K="v"''',
    '''
type:[a "b"]
name:host comment:; why
name:on literal:yes
keyword:export name:K string:"v"''',
  ),
  'html': (
    '''
<!-- a
b --><p class="x" data-n=1>Don't &amp; "stop"</p>
<script>
const a = 1; // b
</script><style>
.a:hover { color: #fff }
</style>
<a
  href="x
 y">''',
    '''
comment:<!-- a
comment:b --> keyword:p name:class string:"x" name:data-n string:1 literal:&amp; keyword:p
keyword:script
keyword:const number:1 comment:// b
keyword:script keyword:style
type:.a:hover name:color number:#fff
keyword:style
keyword:a
name:href string:"x
string:y"''',
  ),
  'scss': (
    '''
a:hover, .b {
  color: var(--x); // c
  margin:
    0 4px;
  &:focus { top: -1px !important }
}
@media (min-width: 9em) {''',
    '''
keyword:a type::hover type:.b
name:color name:var name:--x comment:// c
name:margin
number:0 number:4px
type::focus name:top number:-1px keyword:!important

keyword:@media number:9em''',
  ),
  'markdown': (
    '''
---
title: A
---
# Head `x`
- [x] see [it](a.md) and `b`
```js
let a = 1
```
at https://x.dev/a.
```
raw
```
---''',
    '''

name:title

keyword:# Head `x`
literal:- [x] name:it string:a.md string:`b`
type:js
keyword:let number:1

name:https://x.dev/a

string:raw

''',
  ),
  'bash': (
    r'''
if ! grep -q "a b" $FILE; then exit 1; fi # c
A=1 make --jobs=4 it's
still' && cat <<'EOF' > x
if $HOME
EOF
for f in *.txt; do echo ${f%.*} \
  done; done''',
    r'''
keyword:if keyword:! name:grep type:-q string:"a b" name:$FILE keyword:then keyword:exit number:1 keyword:fi comment:# c
name:A number:1 name:make type:--jobs string:'s
string:still' name:cat type:<<'EOF'
string:if $HOME
type:EOF
keyword:for keyword:in keyword:do name:echo name:${f%.*}
keyword:done''',
  ),
  'console': (r'$ git log', 'name:git'),
  'dockerfile': (
    r'''
FROM a:1 AS b
RUN npm ci \
  && npm test''',
    '''
keyword:FROM
keyword:RUN name:npm
name:npm''',
  ),
  'ts': (
    '''
const a = { type: 'x', get(b?: T) { return /['"]/.test(b.in) } };
let t = `one
two // three`; type A = B / C / 2''',
    '''
keyword:const name:type string:'x' name:get name:b type:T keyword:return string:/['"]/ name:test
keyword:let string:`one
string:two // three` keyword:type type:A type:B type:C number:2''',
  ),
  'tsx': (
    'return <Row id="a"><b /></Row> // c',
    'keyword:return type:Row name:id string:"a" keyword:b type:Row comment:// c',
  ),
  'dart': (
    r"""
@override
final a = r'\', b = '''x
'y' ''', c = Foo.bar(d: 0xFF);""",
    r"""
type:@override
keyword:final string:r'\' string:'''x
string:'y' ''' type:Foo name:bar name:d number:0xFF""",
  ),
  'python': (
    '''
def f(self): # a
    """One

    if two
    """
    return f"{x}" if match else None''',
    '''
keyword:def name:f keyword:self comment:# a
string:"""One

string:if two
string:"""
keyword:return string:f"{x}" keyword:if keyword:else literal:None''',
  ),
  'rust': (
    r"fn a<'b>(c: &'b str) { vec!['d', '\''] }",
    r"keyword:fn name:a type:'b type:'b type:str name:vec string:'d' string:'\''",
  ),
  'cpp': (
    '''
#include <map>
auto a = std::move(b);''',
    '''
keyword:#include string:<map>
keyword:auto name:move''',
  ),
  'sql': (
    '''
SELECT count(*) FROM a -- b
where c = 'd' and e is NULL''',
    '''
keyword:SELECT name:count keyword:FROM comment:-- b
keyword:where string:'d' keyword:and keyword:is keyword:NULL''',
  ),
  'php': (
    r'function a($b) { return $this->c("d"); }',
    r'keyword:function name:a name:$b keyword:return name:$this name:c string:"d"',
  ),
  'diff': (
    '''
--- a/x
+++ b/x
@@ -1 +1 @@
-old
+new
 same''',
    '''
comment:--- a/x
comment:+++ b/x
type:@@ -1 +1 @@
removed:-old
added:+new
''',
  ),
  // One per rule the general reader gained: primes that are not quotes,
  // comments that must start their line, and multi-line marks of their own.
  'haskell': (
    '''
{- a "quote"
   more -}
module Main where -- why
sum' :: [Int] -> Int
sum' xs = foldl' (+) 0 xs ++ show 'a' ''',
    """
comment:{- a "quote"
comment:more -}
keyword:module type:Main keyword:where comment:-- why
type:Int type:Int
number:0 string:'a'""",
  ),
  'matlab': (
    '''
function y = fit(x) % why
  y = x' * [1 2]' + size('a b', 1);
end''',
    '''
keyword:function name:fit comment:% why
number:1 number:2 name:size string:'a b' number:1
keyword:end''',
  ),
  'verilog': (
    '''
module top(input clk); // why
  assign y = 8'hFF & {a, "s"};
endmodule''',
    '''
keyword:module name:top keyword:input comment:// why
keyword:assign number:8 string:"s"
keyword:endmodule''',
  ),
  'batch': (
    '''
@echo off
REM it's "nothing"
if "%1"=="" goto :end
:: also nothing
call build.cmd''',
    '''
type:@echo
comment:REM it's "nothing"
keyword:if string:"%1" string:"" keyword:goto
comment::: also nothing
keyword:call''',
  ),
  'vb': (
    '''
Dim n As Integer = 3 ' why
Rem not code
Return "it's"''',
    '''
keyword:Dim keyword:As type:Integer number:3 comment:' why
comment:Rem not code
keyword:Return string:"it's"''',
  ),
  'vim': (
    '''
" a comment
let g:name = "value"
set number''',
    '''
comment:" a comment
keyword:let string:"value"
keyword:set''',
  ),
  'asm': (
    '''
# a comment
loop: mov x0, #16 ; why
  add x1, x0, 0x1F''',
    '''
comment:# a comment
name:loop keyword:mov number:16 comment:; why
keyword:add number:0x1F''',
  ),
  'nix': (
    '''
{ pkgs, ... }: let name = "a"; in {
  script = ''
    echo # not a comment
  '';  # why
}''',
    """
keyword:let name:name string:"a" keyword:in
name:script string:''
string:echo # not a comment
string:'' comment:# why
""",
  ),
  'elixir': (
    '''
defmodule App do
  @doc """
  Runs it.
  """
  def run(name: n), do: n # why
end''',
    '''
keyword:defmodule type:App keyword:do
type:@doc string:"""
string:Runs it.
string:"""
keyword:def name:run name:name name:do comment:# why
keyword:end''',
  ),
  'cmake': (
    '''
#[[ a
long ]]
project(app VERSION 1.2) # why
if(NOT DEFINED X)
  set(X "a;b")
endif()''',
    '''
comment:#[[ a
comment:long ]]
keyword:project number:1.2 comment:# why
keyword:if keyword:NOT keyword:DEFINED
keyword:set string:"a;b"
keyword:endif''',
  ),
  'latex': (
    r'''
\begin{align*} % why
  E = mc^2 \label{eq:one}
\end{align*}
Text with \textbf{10 words}.''',
    r'''
keyword:\begin type:{align*} comment:% why
name:E number:2 keyword:\label
keyword:\end type:{align*}
keyword:\textbf number:10''',
  ),
  'bibtex': (
    '''
@article{key2020,
  author = {A. Name},
  year = 2020
}''',
    '''
keyword:@article
name:author
name:year number:2020
''',
  ),
};

void main() {
  for (final MapEntry(key: language, value: (source, expected))
      in _samples.entries) {
    test('$language is read by its own rules', () {
      expect(_read(language, source), expected);
    });
  }

  test('every language keeps every character, by line and as a block', () {
    final sources = [
      for (final (source, _) in _samples.values) source,
      '\u4f60\u597d: "\u{1F600}" # \u00e9\r\n\ttab\r\n',
      '\'"`<!--/*[[{{((\\',
    ];
    final languages = {
      ..._samples.keys,
      for (final extension in highlightableFileExtensions)
        fileLanguageIdFor('x.$extension')!,
    };
    for (final language in languages) {
      for (final source in sources) {
        final lines = source.split('\n');
        final highlighter = TranscriptCodeLineHighlighter(
          lines,
          language: language,
        );
        expect(highlighter.hasProfile, isTrue, reason: language);
        expect(
          [
            for (var i = 0; i < lines.length; i++)
              highlighter.tokensFor(i).map((token) => token.text).join(),
          ],
          lines,
          reason: language,
        );
        expect(
          highlightTranscriptCode(
            source,
            language: language,
          ).map((token) => token.text).join(),
          source,
          reason: language,
        );
      }
    }
  });

  test('a block still being written reads as it would from its top', () {
    for (final MapEntry(key: language, value: (source, _))
        in _samples.entries) {
      final stream = TranscriptCodeStreamHighlighter(language: language);
      // Chunks that end in the middle of words, marks and lines.
      for (var end = 1; end < source.length + 5; end += 5) {
        final version = source.substring(0, math.min(end, source.length));
        expect(
          stream.highlight(version).tokens,
          highlightTranscriptCode(version, language: language),
          reason: '$language up to $end',
        );
      }
      // One that is not the last one with more at its end.
      final other = '\n$source';
      expect(
        stream.highlight(other).tokens,
        highlightTranscriptCode(other, language: language),
        reason: '$language rewritten',
      );
    }
  });

  test('a block over the run limit gives up names and operators first', () {
    // About 12 runs a line in full, and 4 without the finer kinds.
    final source = 'if (a.b(C, d) == e.f) return g; // h\n' * 600;
    final result = highlightTranscriptCodeDetailed(source, language: 'java');
    expect(result.declined, isNull);
    expect(result.tokens.map((token) => token.kind).toSet(), {
      TranscriptCodeTokenKind.keyword,
      TranscriptCodeTokenKind.plain,
      TranscriptCodeTokenKind.comment,
    });
  });
}
