import { useMemo, useState } from 'react';
import { ArrowRight, BellDot, CheckCheck, ChevronLeft, ChevronRight, CircleDashed, Clock3, ListChecks, Plus, Server, Zap } from 'lucide-react';
import type { AttentionEventView, SessionInfo } from '@cosyncing/protocol';
import type { Client } from '@cosyncing/broker-client';
import { project, sessionKey } from '@cosyncing/client-core';
import { sessionVisible, type Visibility } from './session-list';
import { Today } from './reports';
import { t } from './i18n';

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
  ['Recent sessions', Clock3], ['Working', Zap], ['Waiting for you', BellDot], ['Unread completions', CheckCheck],
] as const;
const pageSize = 10;
export function Overview({ sessions, events, complete, background, ide, hidden, open, read, all, create, usage, client }: Visibility & {
  sessions: SessionInfo[]; events: AttentionEventView[]; complete: boolean; client: Client;
  open(key: string): void; read(event: AttentionEventView): void; all(): void; create(): void; usage(): void;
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
  return <section className="overview">
    <header className="page-title"><h1>{t('Overview')}</h1>
      <button className="outline" onClick={all}><Server/>{t('All servers')}</button>
      <button className="primary" onClick={create}><Plus/>{t('New session')}</button>
    </header>
    <div className="queues">{queues.map(([label, Icon], i) => {
      const total = rows[i]?.length ?? completions.length;
      return <button key={label} aria-pressed={i === category} onClick={() => { select(i); start(0); }}>
        <Icon/>{t(label)}<b>{rows[i] && !complete && !total ? '—' : total}</b>
      </button>;
    })}</div>
    <section className="queue" aria-label={t(queues[category]![0])}>
      {current ? current.slice(from, end).map(s =>
        <button key={sessionKey(s)} className="queue-row" onClick={() => open(sessionKey(s))}>
          <div className="queue-name"><strong className="truncate">{s.title || s.id}</strong>
            <small className="truncate">{project(s)} · {s.tool}</small></div>
          <small className="state"><i className={s.status}/>{t(s.status === 'needs-input' ? 'Waiting for you' : s.status === 'working' ? 'Working' : 'Idle')}</small>
          {lastActive(s.updatedAt)}<ChevronRight/>
        </button>) : completions.slice(from, end).map(e =>
        <button key={e.id} className="queue-row" onClick={() => read(e)}>
          <CheckCheck/><div className="queue-name"><strong className="truncate">{e.sessionTitle || e.title}</strong>
            <small className="truncate">{e.sessionTitle ? e.title : e.summary}</small></div>
          {lastActive(e.updatedAt)}<ArrowRight/>
        </button>)}
      {!count && <div className="empty"><ListChecks/>{t(!complete && current ? 'Incomplete list' :
        category === 3 ? 'No unread completions' : category === 2 ? 'No pending decisions.' : 'No matching sessions')}</div>}
    </section>
    {count > pageSize && <div className="pager">
      <button disabled={!from} title={t('Previous page')} onClick={() => start(from - pageSize)}><ChevronLeft/></button>
      <small aria-live="polite">{from + 1}–{Math.min(count, end)} / {count}</small>
      <button disabled={end >= count} title={t('Next page')} onClick={() => start(end)}><ChevronRight/></button>
    </div>}
    <Today client={client} usage={usage}/>
  </section>;
}
