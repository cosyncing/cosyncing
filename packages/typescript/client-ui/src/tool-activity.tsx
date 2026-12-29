import { useState } from 'react';
import { Braces, ChevronRight, CircleAlert, FilePenLine, FileText, Globe, Layers, MessageSquare, Search, Terminal, type LucideIcon } from 'lucide-react';
import { type Row, words } from '@cosyncing/client-core';
import { formatMessage, t } from './i18n';
import { elapsed } from './counts';
import type { Attachment } from './panels';
import { cleanText, ToolOutput, type Call, type Result } from './tool-output';

type Action = { key: string; resultKey?: string; call?: Call; result?: Result };
type Thought = { key: string; thought: string };
type Step = Action | Thought;
export type DisplayRow = Row & { action?: Action; steps?: Step[]; files?: Attachment[] };

function outcome({ result, call }: Action) {
  const semantic = result?.semantic ?? call?.semantic;
  const state = semantic?.kind === 'command' ? semantic.state : undefined;
  if (state === 'interrupted') return 'Interrupted';
  if (state === 'failed' || result?.isError || result?.exitCode) return 'Failed';
  if (state === 'running' && (!result || result.semantic)) return 'Working';
  return undefined;
}

// Project the joined history without modifying it. Match concurrent operations
// by identity even when their results arrive out of order or on the next page.
export function toolRows(rows: Row[], full: boolean, target?: string): DisplayRow[] {
  const results = new Map<string, { key: string; message: Result; index: number }>();
  const calls = new Set<string>();
  rows.forEach(({ message, key }, index) => {
    if (message.type === 'tool-call' && message.callId) calls.add(message.callId);
    if (message.type === 'tool-result' && message.callId && !message.pending)
      results.set(message.callId, { key, message, index });
  });
  const visible: DisplayRow[] = [];
  let batch: DisplayRow[] = [];
  function flush() {
    // Only include thoughts between otherwise foldable actions.
    const last = batch.findLastIndex(row => row.action);
    if (last > 0) {
      const steps = batch.slice(0, last + 1).map(row => row.action ?? { key: row.key, thought: words(row.message) });
      // The last result stays put when older steps (even its call) arrive.
      const tail = batch[last]!;
      visible.push({ ...tail, key: tail.action!.resultKey!, steps }, ...batch.slice(last + 1));
    } else visible.push(...batch);
    batch = [];
  }
  rows.forEach((row, index) => {
    const m = row.message;
    if (m.type === 'thinking' && batch.length && row.key !== target) {
      batch.push(row);
      return;
    }
    if (m.type !== 'tool-call' && m.type !== 'tool-result') {
      flush();
      visible.push(row);
      return;
    }
    if (m.type === 'tool-result' && (m.pending || calls.has(m.callId))) return;
    const pair = results.get(m.callId);
    const selected = row.key === target || (target !== undefined && pair?.key === target);
    const key = selected && target ? target : row.key;
    const action: Action = m.type === 'tool-call' ? { key, call: m, result: pair?.message, resultKey: pair?.key } :
      { key, result: m, resultKey: row.key };
    const status = outcome(action);
    const kind = m.toolClass ?? action.result?.toolClass;
    if (!selected && !status && kind === 'script' && pair &&
        rows.slice(index + 1, pair.index).some(inner => inner.message.type === 'tool-call')) return;
    if (!full && !selected && !status && kind !== 'message') return;
    const item = { ...row, key, action };
    if (action.result && !status && kind !== 'message' && !selected) batch.push(item);
    else {
      flush();
      visible.push(item);
    }
  });
  flush();
  return visible;
}

type Heading = { Icon: LucideIcon; title: string; detail?: string; path?: string };
// Name the file first. Its folder follows quietly, and the row's tooltip and
// opened body keep the whole path.
function place(path: string, title: (name: string) => string) {
  const parts = path.split(/[\\/]/).filter(Boolean);
  const name = parts.pop() ?? path;
  return { title: title(name), detail: parts.length ? (parts.length > 2 ? '…/' : '') + parts.slice(-2).join('/') : undefined, path };
}
function heading(action: Action) {
  const { call, result } = action;
  const semantic = result?.semantic ?? call?.semantic;
  const args = call?.args && typeof call.args === 'object' ? call.args as Record<string, unknown> : {};
  const field = (key: string) => typeof args[key] === 'string' ? args[key].trim() : '';
  const kind = call?.toolClass ?? result?.toolClass;
  const name = call?.toolName || result?.toolName || '';
  const hint = call?.title || result?.title;
  if (semantic?.kind === 'command' || kind === 'execute') {
    const command = semantic?.kind === 'command' ? semantic.command : field('command') || field('cmd');
    const description = field('description') || field('explanation') || (kind === 'lookup' ? hint : '');
    const short = command?.replace(/^\s*cd\s+[^;&\n]+(?:&&|;)\s*/, '');
    return { Icon: Terminal, title: description || short || hint || name, detail: description ? short : undefined };
  }
  if (semantic?.kind === 'file-read')
    return { Icon: FileText, ...place(semantic.path, name => formatMessage('Read {name}', { name })) };
  if (semantic?.kind === 'search')
    return { Icon: Search, title: semantic.query ? formatMessage('Search for "{query}"', { query: semantic.query }) : t('Search files'), detail: semantic.scope };
  if (semantic?.kind === 'web')
    return { Icon: Globe, title: semantic.query ? formatMessage('Search the web for "{query}"', { query: semantic.query }) :
      semantic.url ? formatMessage('Open {site}', { site: semantic.url }) : hint || t('Search the web') };
  if (kind === 'edit' || result?.diff) {
    const files = result?.fileChanges;
    const path = files?.[0]?.path || result?.path || field('path') || field('file_path');
    const completed = result && !outcome(action);
    const verb = !completed ? 'Edit {name}' : ({
      create: 'Created {name}', delete: 'Deleted {name}', rename: 'Renamed {name}', edit: 'Edited {name}',
    })[files?.[0]?.operation ?? 'edit'];
    if (completed && files && files.length > 1) return { Icon: FilePenLine, title: formatMessage('Changed {count} files', { count: files.length }) };
    return { Icon: FilePenLine, ...(path ? place(path, name => formatMessage(verb, { name })) : { title: hint || t('Changes') }) };
  }
  if (kind === 'script') return { Icon: Braces, title: hint || t('Run a script') };
  const title = hint || name.replace(/[_-]+/g, ' ');
  return { Icon: kind === 'message' ? MessageSquare : Braces,
    title: title.charAt(0).toUpperCase() + title.slice(1),
    detail: field('query') || field('path') || field('url') || field('description') };
}

export function ToolAction({ action, selected }: { action: Action; selected?: boolean }) {
  const [open, toggle] = useState(!!selected);
  const { Icon, title, detail, path } = heading(action) as Heading;
  const { result } = action;
  const status = outcome(action);
  const error = status === 'Failed' || status === 'Interrupted';
  const text = cleanText(title.slice(0, 512));
  return <details className="tool-action" data-step={action.key} open={open} onToggle={event => toggle(event.currentTarget.open)}>
    <summary title={path}>
      <Icon/><span className="tool-name"><span className="truncate">{text}</span>
        {detail && detail !== title && <small className="truncate">{cleanText(detail.slice(0, 512))}</small>}</span>
      {status ? <strong className={error ? 'unsuccessful' : 'active-tool'}>{error && <CircleAlert/>}{t(status)}</strong> :
        result?.additions || result?.deletions ? <span className="change-totals">+{result.additions ?? 0} −{result.deletions ?? 0}</span> :
        result?.durationMs != null && result.durationMs >= 3000 && <small>{elapsed(result.durationMs)}</small>}
      <ChevronRight/>
    </summary>
    {open && <ToolOutput call={action.call} result={action.result}/>}
  </details>;
}

export function ToolGroup({ steps }: { steps: Step[] }) {
  const [open, toggle] = useState(false);
  const actions = steps.filter((step): step is Action => !('thought' in step));
  const names = new Set(actions.map(item => {
    const kind = item.result?.semantic?.kind ?? item.call?.semantic?.kind;
    return kind === 'file-read' ? t('Files') : kind === 'command' ? t('Commands') :
      kind === 'search' ? t('Search') : kind === 'web' ? t('Web') : heading(item).title;
  }));
  return <details className="tool-group" open={open} onToggle={event => toggle(event.currentTarget.open)}>
    <summary><Layers/>{formatMessage('{count} steps', { count: actions.length })}
      <small className="truncate">{[...names].slice(0, 3).join(' · ')}</small><ChevronRight/></summary>
    {open && steps.map(step => 'thought' in step ?
      <details key={step.key} data-step={step.key}><summary>{t('Thinking')}</summary><pre>{step.thought}</pre></details> :
      <ToolAction key={step.key} action={step}/>)}
  </details>;
}
