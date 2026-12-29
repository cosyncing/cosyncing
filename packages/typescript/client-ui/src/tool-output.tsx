import { createContext, useContext, useState } from 'react';
import type { AgentMessage, ToolSemantic } from '@cosyncing/protocol';
import type { Client, Ref } from '@cosyncing/broker-client';
import { ExternalLink } from 'lucide-react';
import { t, tr } from './i18n';
import { Code, languageOf, Excerpt } from './code';
import { DiffReference, Lines } from './diff';
import { Middle } from './common';

export type Call = Extract<AgentMessage, { type: 'tool-call' }>;
export type Result = Extract<AgentMessage, { type: 'tool-result' }>;

// Terminal styling and hyperlink escapes aren't part of the readable output.
// Keep text inert, including URLs and HTML supplied by a tool.
export function cleanText(text: string) {
  return text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Unwrap text parts and JSON returned as text, without interpreting mixed or
// binary content as markup. Limit work for logs and nested envelopes.
function content(value: unknown, depth = 0): unknown {
  if (depth >= 6) return value;
  if (typeof value === 'string' && value.length < 65536 && /^\s*[\[{]/.test(value)) {
    try { return content(JSON.parse(value), depth + 1); } catch { return value; }
  }
  if (Array.isArray(value) && value.length && value.length <= 100 &&
      value.every(item => record(item) && item.type === 'text' && typeof item.text === 'string')) {
    return content(value.map(item => item.text).join('\n'), depth + 1);
  }
  if (record(value)) {
    if (value.type === 'text' && typeof value.text === 'string') return content(value.text, depth + 1);
    if (typeof value.content === 'string' || Array.isArray(value.content)) return content(value.content, depth + 1);
    if (value.output !== undefined && Object.keys(value).every(key => ['output', 'metadata', 'exit_code'].includes(key)))
      return content(value.output, depth + 1);
  }
  return value;
}

// Only paths from a tool's structured fields become links. A path-like word
// in prose or output may not exist, and a dead link is worse than plain text.
type WorkspaceAccess = { client: Client; target: Ref; open(path: string, line?: number): void };
export const Workspace = createContext<WorkspaceAccess | undefined>(undefined);
export function FileLink({ path, line }: { path: string; line?: number }) {
  const workspace = useContext(Workspace);
  const label = path + (line ? ':' + line : '');
  return workspace ? <button aria-label={label} className="file-link" title={tr('openFile')} onClick={() => workspace.open(path, line)}>
    <Middle value={label}/><ExternalLink/></button> : <small>{path}</small>;
}

function Text({ text, language }: { text: string; language?: string }) {
  const [limit, set] = useState(8192);
  return <><pre><Code text={cleanText(text.slice(0, limit))} language={language}/></pre>
    {text.length > limit && <button onClick={() => set(limit + 8192)}>{t('Show more')}</button>}</>;
}

function cell(value: unknown) {
  if (value == null) return '—';
  if (Array.isArray(value)) return '[' + value.length + ']';
  if (record(value)) return '…';
  const text = String(value);
  return cleanText(text.slice(0, 256)) + (text.length > 256 ? '…' : '');
}

export function StructuredValue({ value }: { value: unknown }) {
  const data = content(value);
  if (Array.isArray(data) && data.length) {
    const rows = data.slice(0, 30);
    if (rows.every(record)) {
      const keys = [...new Set(rows.flatMap(row => Object.keys(row).slice(0, 6)))].slice(0, 6);
      return <div className="tool-table"><table><thead><tr>{keys.map(key =>
        <th key={key}>{key}</th>)}</tr></thead><tbody>{rows.map((row, i) => <tr key={i}>
          {keys.map(key => <td key={key}>{cell(Object.hasOwn(row, key) ? row[key] : undefined)}</td>)}</tr>)}</tbody></table>
        {rows.length < data.length && <small>{rows.length} / {data.length}</small>}</div>;
    }
    return <Text text={rows.map(cell).join('\n') + (rows.length < data.length ? '\n…' : '')}/>;
  }
  if (record(data)) {
    const fields = Object.entries(data);
    return <dl>{fields.slice(0, 16).map(([name, value]) => <div key={name}>
      <dt>{name.replaceAll('_', ' ')}</dt><dd>{cell(value)}</dd></div>)}
      {fields.length > 16 && <small>16 / {fields.length}</small>}</dl>;
  }
  return <Text text={typeof data === 'string' ? data : cell(data)}/>;
}

function Output({ result, semantic }: { result: Result; semantic?: ToolSemantic }) {
  const workspace = useContext(Workspace);
  if (result.diff) return <Lines diff={result.diff}/>;
  // The server keeps a large diff to itself until someone asks for it.
  if (result.diffRef && workspace) return <DiffReference body={result.diffRef} client={workspace.client} target={workspace.target}/>;
  if (semantic?.kind === 'command' && (semantic.stdout?.text || semantic.stderr?.text)) {
    return <>{[semantic.stdout, semantic.stderr].map((stream, index) => stream?.text && <div key={index}>
      <small>{index ? 'stderr' : 'stdout'}</small>
      <Text text={(stream.truncated ? '…\n' : '') + stream.text}/></div>)}</>;
  }
  if (semantic?.kind === 'command' && typeof result.result === 'string') {
    // Drop a complete leading execution header in the preview only. Never
    // infer command status from the text printed by the command itself.
    const text = result.result.replace(/^Chunk ID: [^\r\n]+\r?\nWall time: [\d.]+ seconds\r?\nProcess (?:exited with code -?\d+|running with session ID \d+)\r?\n(?:Original token count: \d+\r?\n)?Output:\r?\n/, '');
    return text ? <StructuredValue value={text}/> : <small>{t('No output')}</small>;
  }
  if (semantic?.kind === 'file-read' && semantic.unavailable) {
    return <small>{t({ missing: 'The file could not be found.', unreadable: 'The file could not be read.',
      empty: 'The file is empty.', binary: 'No text preview: the file is binary.' }[semantic.unavailable])}</small>;
  }
  if (semantic?.kind === 'file-read' && semantic.preview) {
    const start = semantic.startLine;
    return <>{start == null ? <Text language={languageOf(semantic.path)} text={semantic.preview}/> :
      <Excerpt text={cleanText(semantic.preview)} path={semantic.path} start={start}/>}
      {semantic.previewTruncated && !result.truncated && <small>{t('Preview truncated.')}</small>}</>;
  }
  if (semantic?.kind === 'search' && semantic.groups?.length) {
    return <>{semantic.groups.slice(0, 40).map((group, i) => <div key={i}>
      {group.path && <FileLink path={group.path} line={group.matches?.[0]?.line}/>}
      {!!group.matches?.length && <Text language={group.path && languageOf(group.path)} text={group.matches.map(m =>
        (m.line == null ? '' : m.line + '  ') + m.text + (m.truncated ? '…' : '')).join('\n') + (group.truncated ? '\n…' : '')}/>}</div>)}
      {(semantic.truncated || semantic.groups.length > 40) && <small>…</small>}</>;
  }
  if (semantic?.kind === 'web' && semantic.results?.length) {
    return <Text text={semantic.results.map(r => [r.title, r.url, r.snippet, r.truncated && '…'].filter(Boolean).join('\n'))
      .join('\n\n') + (semantic.truncated ? '\n…' : '')}/>;
  }
  if (result.result == null || result.result === '') return <small>{t('No output')}</small>;
  return <StructuredValue value={result.result}/>;
}

export function ToolOutput({ call, result }: { call?: Call; result?: Result }) {
  const [raw, show] = useState(false);
  const semantic = result?.semantic ?? call?.semantic;
  const files: { path: string; line?: number }[] = semantic?.kind === 'file-read' ?
    semantic.unavailable === 'missing' ? [] : [{ path: semantic.path, line: semantic.startLine }] :
    result?.fileChanges?.filter(file => file.operation !== 'delete').map(({ path }) => ({ path })) ?? (result?.path && (result.diff || result.diffRef) ? [{ path: result.path }] : []);
  return <div className="tool-output">
    {files.slice(0, 40).map(file => <FileLink key={file.path} {...file}/>)}
    {semantic?.kind === 'command' ? <>
      {semantic.cwd && <small>{semantic.cwd}</small>}<Text text={'$ ' + semantic.command} language="sh"/>
    </> : call?.args != null && !semantic && !result?.diff && !result?.diffRef && <StructuredValue value={call.args}/>}
    {result && <>
      <Output result={result} semantic={semantic}/>
      {result.truncated && <small>{t('Output truncated.')}</small>}
    </>}
    <div className="bar">
      {result?.exitCode != null && <small>{t('Exit code')} {result.exitCode}</small>}
      <button aria-expanded={raw} onClick={() => show(!raw)}>{t('Raw data')}</button>
    </div>
    {raw && <Text text={JSON.stringify({ input: call?.args, output: result?.result }, null, 2)}/>}
  </div>;
}
