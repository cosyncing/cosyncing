import { useMemo, useState } from 'react';
import { CheckCheck, ChevronLeft, ChevronRight, Server } from 'lucide-react';
import type { AttentionEventView, SessionInfo } from '@cosyncing/protocol';
import type { Client } from '@cosyncing/broker-client';
import { project, sessionKey } from '@cosyncing/client-core';
import { AgentMark, sessionVisible, type Visibility } from './session-list';
import { Quotas, Today } from './reports';
import { msg, t, tr } from './i18n';

// A subagent reports to its parent, never directly to the Overview queue.
// Walk each working branch back to its first non-subagent, cutting cycles.
function overviewRows(sessions: SessionInfo[], visibility: Visibility) {
  const parents = new Map<string, SessionInfo>();
  for (const s of sessions) parents.set(sessionKey({ tool: s.tool, id: s.nativeId || s.id }), s);
  const owners = new Set<SessionInfo>();
  const visited = new Set<SessionInfo>();
  for (const s of sessions) {
    if (s.origin !== 'subagent' || s.status !== 'working') continue;
    let node: SessionInfo | undefined = s;
    while (node?.origin === 'subagent' && node.parentThreadId && !visited.has(node)) {
      visited.add(node);
      node = parents.get(sessionKey({ tool: node.tool, id: node.parentThreadId }));
    }
    if (node && node.origin !== 'subagent') owners.add(node);
  }
  return sessions.filter(s => s.origin !== 'subagent' && sessionVisible(s, visibility))
    .map(s => s.status === 'idle' && owners.has(s) ? { ...s, status: 'working' as const } : s)
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

function lastActive(timestamp: number | undefined) {
  if (!timestamp) return null;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return null;
  const locale = document.documentElement.lang;
  const options: Intl.DateTimeFormatOptions = date.toDateString() === new Date().toDateString() ? { hour: 'numeric', minute: '2-digit' } :
    { day: 'numeric', month: 'short' };
  return <time dateTime={date.toISOString()} title={date.toLocaleString(locale)}>
    {date.toLocaleString(locale, options)}
  </time>;
}

const queues = [
  { label: msg('attentionPageRecent') }, { label: msg('workspaceRunning'), hint: msg('workspaceRunningDetail'), mark: 'working' },
  { label: msg('workspaceWaiting'), hint: msg('workspaceWaitingDetail'), mark: 'needs-input' },
  { label: msg('workspaceUnreadCompletions'), hint: msg('workspaceCompletionsDetail'), mark: 'unread' },
];
const pageSize = 10;
export function Overview({ sessions, events, complete, background, ide, hidden, open, read, all, usage, quota, client }: Visibility & {
  sessions: SessionInfo[]; events: AttentionEventView[]; complete: boolean; client: Client; all?(): void;
  open(key: string): void; read(event: AttentionEventView): void; usage(): void; quota(): void;
}) {
  const [category, select] = useState(0);
  const [offset, start] = useState(0);
  const rows = useMemo(() => {
    const recent = overviewRows(sessions, { background, ide, hidden });
    return [recent, recent.filter(s => s.status === 'working'), recent.filter(s => s.status === 'needs-input')];
  }, [sessions, background, ide, hidden]);
  const completions = useMemo(() => events.filter(e =>
    (e.kind === 'run-finished' || e.kind === 'goal-finished') && !e.readAt && !e.dismissedAt), [events]);
  const current = rows[category];
  const count = current?.length ?? completions.length;
  const from = Math.min(offset, Math.max(0, Math.ceil(count / pageSize) - 1) * pageSize);
  const end = from + pageSize;
  return <section className="overview dashboard">
    <header className="page-title"><div><small>{new Date().toLocaleDateString(document.documentElement.lang,
      { weekday: 'long', day: 'numeric', month: 'long' })}</small><h1>{tr('workspaceOverviewHeading')}</h1></div>
      {all && <button onClick={all}><Server/>{t('All servers')}</button>}
    </header>
    <div className="queues">{queues.map(({ label, hint, mark }, i) => {
      const total = rows[i]?.length ?? completions.length;
      return i > 0 && <button key={label} aria-pressed={i === category} onClick={() => { select(i === category ? 0 : i); start(0); }}>
        <strong>{rows[i] && !complete && !total ? '—' : total}</strong><span><i className={mark}/>{tr(label)}</span><small>{tr(hint!)}</small>
      </button>;
    })}</div>
    <section className="activity"><header><h3>{tr('workspaceToday')}</h3><button onClick={usage}>{tr('workspaceUsageDetails')}<ChevronRight/></button></header>
      <Today client={client}/></section>
    <section className="queue" aria-label={tr(queues[category]!.label)}>
      <header><h3>{tr(queues[category]!.label)}</h3>{category > 0 && <button onClick={() => { select(0); start(0); }}>{tr(queues[0]!.label)}</button>}</header>
      {current ? current.slice(from, end).map(s =>
        <button key={sessionKey(s)} className="queue-row" onClick={() => open(sessionKey(s))}>
          <AgentMark tool={s.tool}/><strong className="truncate">{s.title || s.id}</strong>
          {s.status !== 'idle' && <i className={s.status} title={t(s.status === 'needs-input' ? 'Waiting for you' : 'Working')}/>}
          <small className="truncate">{project(s)}</small>{lastActive(s.updatedAt)}
        </button>) : completions.slice(from, end).map(e =>
        <button key={e.id} className="queue-row" onClick={() => read(e)}>
          <CheckCheck/><strong className="truncate">{e.sessionTitle || e.title}</strong>
          <small className="truncate">{e.sessionTitle ? e.title : e.summary}</small>{lastActive(e.updatedAt)}
        </button>)}
      {!count && <p className="hint">{!complete && current ? t('Incomplete list') : tr('workspaceNothingHere')}</p>}
    </section>
    {count > pageSize && <div className="pager">
      <button disabled={!from} title={t('Previous page')} onClick={() => start(from - pageSize)}><ChevronLeft/></button>
      <small aria-live="polite">{from + 1}–{Math.min(count, end)} / {count}</small>
      <button disabled={end >= count} title={t('Next page')} onClick={() => start(end)}><ChevronRight/></button>
    </div>}
    <section className="limits"><header><h3>{tr('settingsQuotaPanelTitle')}</h3><button onClick={quota}>{tr('settingsEnhancementAgentsQuota')}<ChevronRight/></button></header>
      <Quotas client={client}/></section>
  </section>;
}
