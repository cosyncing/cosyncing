import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Clock } from 'lucide-react';
import type { ScheduleRecord } from '@cosyncing/protocol';
import { project, sessionKey, type Account, type Host, type RosterNode } from '@cosyncing/client-core';
import { AgentMark, StatusMark, ownSessions, type Visibility } from './session-list';
import { Quotas, Today, type Reading } from './reports';
import { eventStatus, when, type Notice } from './tools';
import { t, tr } from './i18n';

type Source = Pick<Reading, 'usage' | 'quota'> & {
  account: Account; name: string; color: number; lineage: Map<string, RosterNode>; complete: boolean;
  unread?: Set<string>; selected?: string[];
};
const pageSize = 10;
const marks = ['working', 'needs-input', 'unread'] as const;

export function Overview({ sources, scope, notices, loading, host, accounts, revision, open, read, inbox, scheduled, usage, quota, ...visibility }: Visibility & {
  sources: Source[]; scope: ReactNode; notices: Notice[]; loading: boolean; host: Host; accounts: Account[]; revision: number;
  open(to: { account: Account; key: string; title: string }): void; read(n: Notice): void;
  inbox(): void; scheduled(): void; usage(): void; quota(): void;
}) {
  const [category, select] = useState(0);
  const [offset, start] = useState(0);
  const queue = useRef<HTMLElement>(null);
  const [schedules, setSchedules] = useState(new Map<string, ScheduleRecord[] | null>());
  useEffect(() => {
    let current = true;
    function load() {
      for (const { id } of accounts) {
        void host.client(id).request('schedules', null).then(result => result.schedules, () => null).then(list => {
          if (current) setSchedules(prev => new Map(prev).set(id, list));
        });
      }
    }
    load();
    const timer = setInterval(() => { if (!document.hidden) load(); }, 60000);
    return () => { current = false; clearInterval(timer); };
  }, [host, accounts, revision]);

  const all = sources.length > 1;
  const complete = sources.every(s => s.complete);
  const recent = sources.flatMap(source => ownSessions(source.lineage, visibility).map(node => ({ node, source })))
    .sort((a, b) => (b.node.session.updatedAt ?? 0) - (a.node.session.updatedAt ?? 0));
  const rows = [recent, recent.filter(r => r.node.status === 'working'), recent.filter(r => r.node.status === 'needs-input'),
    recent.filter(r => r.source.unread?.has(r.node.key))];
  const labels = [tr('attentionPageRecent'), tr('workspaceRunning'), t('Waiting'), tr('sessionTurnTelemetryFinishedLabel')];
  const current = rows[category]!;
  const count = current.length;
  const from = Math.min(offset, Math.max(0, Math.ceil(count / pageSize) - 1) * pageSize);
  const end = from + pageSize;
  function show(index: number) {
    select(index);
    start(0);
  }
  const requests = notices.filter(n => eventStatus(n.event) === 'needs-input');
  const weekAgo = Date.now() - 7 * 86400000;
  const notifications = notices.filter(({ event }) => eventStatus(event) !== 'needs-input' &&
    (!event.readAt || event.updatedAt >= weekAgo));
  function note(n: Notice) {
    const { account, event, name } = n;
    const action = event.action;
    const node = action.kind === 'open-session' ? sources.find(s => s.account.id === account.id)?.lineage
      .get(sessionKey({ tool: action.tool, id: action.sessionId })) : undefined;
    const title = node?.session.title || event.sessionTitle;
    const where = [node && project(node.session), all && name].filter(Boolean).join(' · ');
    const request = eventStatus(event) === 'needs-input';
    const headline = request ? event.title : title || event.title;
    const detail = [request ? title : headline === event.title ? event.summary : event.title, where].filter(Boolean).join(' · ');
    return <button className={'note' + (request ? ' request' : event.readAt ? ' read' : '')}
      key={account.id + ':' + event.id} onClick={() => read(n)}>
      <StatusMark status={eventStatus(event)}/><span><strong title={headline}>{headline}</strong>
        {detail && <small title={detail}>{detail}</small>}</span>
      {request ? <b>{tr('review')}</b> : when(event.updatedAt)}
    </button>;
  }
  const upcoming = sources.flatMap(({ account, name, lineage }) => (schedules.get(account.id) ?? [])
    .filter(s => s.state === 'scheduled').map(s => {
      const session = s.sessionId && lineage.get(sessionKey({ tool: s.tool, id: s.sessionId }))?.session;
      const folder = session ? project(session) : s.directory?.split(/[\\/]/).filter(Boolean).pop();
      return { key: account.id + ':' + s.id, title: s.title || s.sessionTitle || s.text, at: s.nextRetryAt ?? s.at,
        where: [folder || s.tool, all && name].filter(Boolean).join(' · ') };
    })).sort((a, b) => a.at - b.at);
  // With nothing to report, the sessions take the second column.
  const quiet = !loading && !requests.length && !notifications.length && !upcoming.length && sources.every(s => schedules.has(s.account.id));
  const queueList = <section className="queue" aria-label={tr('sessionsTitle')} ref={queue} tabIndex={-1}>
    <div className="views">{labels.map((label, i) => <button key={i} aria-pressed={i === category} onClick={() => show(i)}>
      {label}{i > 0 && <small>{rows[i]!.length}</small>}</button>)}</div>
    {current.slice(from, end).map(({ node: { session, key, status }, source }) =>
      <button key={source.account.id + ':' + key} className="queue-row"
        onClick={() => {
          const completion = source.unread?.has(key) && notifications.find(({ account, event }) =>
            account.id === source.account.id && (event.kind === 'run-finished' || event.kind === 'goal-finished') &&
            event.action.kind === 'open-session' && event.action.sessionId === session.id && event.action.tool === session.tool);
          if (completion) read(completion);
          else open({ account: source.account, key, title: session.title || session.id });
        }}>
        <AgentMark tool={session.tool}/><strong className="truncate">{session.title || session.id}</strong>
        <small className="truncate">{project(session)}{all && ' · ' + source.name}</small>
        <StatusMark status={status} unread={source.unread?.has(key)}/>{when(session.updatedAt)}
      </button>)}
    {!count && <p className="hint">{!complete ? t('Incomplete list') : tr('workspaceNothingHere')}</p>}
    {count > pageSize && <div className="pager">
      <button disabled={!from} title={t('Previous page')} onClick={() => start(from - pageSize)}><ChevronLeft/></button>
      <small aria-live="polite">{from + 1}–{Math.min(count, end)} / {count}</small>
      <button disabled={end >= count} title={t('Next page')} onClick={() => start(end)}><ChevronRight/></button>
    </div>}
  </section>;
  return <section className="dashboard">
    <header className="page-title"><div><small>{new Date().toLocaleDateString(document.documentElement.lang,
      { weekday: 'long', day: 'numeric', month: 'long' })}</small><h1>{tr('workspaceOverviewHeading')}</h1></div>
      <div className="queues">{marks.map((mark, i) => {
        const total = rows[i + 1]!.length;
        const pending = i === 2 ? loading : !complete;
        const label = i === 1 ? tr('workspaceWaiting') : labels[i + 1];
        return <button key={mark} title={label} aria-pressed={i + 1 === category} onClick={() => {
          show(i + 1);
          queue.current?.focus({ preventScroll: true });
          queue.current?.scrollIntoView({ block: 'start' });
        }}>
          {!!total && <StatusMark status={mark}/>}<b>{!total && pending ? '—' : total}</b>
          <span>{label}</span>
        </button>;
      })}</div>{scope}
    </header>
    <div className="columns">
      <div className="main-column">
        <Today sources={sources} usage={usage}/>
        <section className="limits"><header><h3>{tr('settingsQuotaPanelTitle')}</h3><small>{tr('settingsQuotaRemainingLegend')}</small>
          <button onClick={quota}>{tr('settingsEnhancementAgentsQuota')}<ChevronRight/></button></header>
          <Quotas compact sources={sources}/>
        </section>
        {!quiet && queueList}
      </div>
      <aside className="rail">
        {requests.length ? <section className="requests"><header><h3>{t('Needs you')}</h3>
          {requests.length > 5 && <button onClick={inbox}>{t('View all')}<ChevronRight/></button>}</header>
          {requests.slice(0, 5).map(note)}
        </section> : quiet ? queueList : loading && !notifications.length && <small role="status">{t('Loading…')}</small>}
        {!!notifications.length && <section className="notifications"><header><h3>{t('Notifications')}</h3>
          <button onClick={inbox}>{t('View all')}<ChevronRight/></button></header>
          {notifications.slice(0, 8).map(note)}
        </section>}
        {!!upcoming.length && <section className="upcoming"><header><h3>{tr('scheduleStateScheduled')}</h3>
          <button onClick={scheduled}>{t('View all')}<ChevronRight/></button></header>
          {upcoming.slice(0, 5).map(s => <button className="note" key={s.key} onClick={scheduled}><Clock/>
            <span><strong className="truncate" title={s.title}>{s.title}</strong><small title={s.where}>{s.where}</small></span>{when(s.at)}</button>)}
        </section>}
        {sources.some(s => schedules.get(s.account.id) === null) && <small>{t('Incomplete list')}</small>}
      </aside>
    </div>
  </section>;
}
