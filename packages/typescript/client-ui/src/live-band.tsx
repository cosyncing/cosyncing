import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Bot, Check, ChevronDown, Circle, CircleCheck, CircleDashed, CircleX, FoldVertical, ListChecks, RefreshCw, Target, Terminal, Workflow, X } from 'lucide-react';
import type { PlanAction } from '@cosyncing/protocol';
import { type Activity, type Conversation, type Goal, type LiveItem, type Phase, type Snapshot, type TaskList,
  errorText, finished, liveItems, sessionKey } from '@cosyncing/client-core';
import { load, save } from './common';
import { clock, compactCount } from './counts';
import { formatMessage, t, tr } from './i18n';
import { cleanText } from './tool-output';

const phaseLabel: Record<Phase, string> = {
  'needs-input': 'Needs input', running: 'Running', paused: 'Paused', failed: 'Failed', done: 'Done',
};
const counted = [['running', '{count} running'], ['paused', '{count} paused'], ['failed', '{count} failed'], ['done', '{count} done']] as const;
const activityLabel = { command: 'Background command', workflow: 'Background workflow', subagent: 'Background agent' };

function mark(item: LiveItem) {
  if (item.kind === 'goal') return <Target/>;
  if (item.kind === 'tasks') return <ListChecks/>;
  return item.value.kind === 'command' ? <Terminal/> : item.value.kind === 'workflow' ? <Workflow/> : <Bot/>;
}
function Status({ phase }: { phase: Phase }) {
  return <span className={'phase ' + phase}><i/>{t(phaseLabel[phase])}</span>;
}

// Tick only while something on screen is actually running.
function useNow(ticking: boolean) {
  const [now, set] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    set(Date.now());
    const timer = setInterval(() => { if (!document.hidden) set(Date.now()); }, 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}
export function useElapsed(running: boolean, startedAt?: number, measured?: number) {
  const [first] = useState(() => Date.now() - (measured ?? 0));
  const now = useNow(running);
  // A quiet agent reports nothing for minutes, so a running card follows the
  // clock. A finished one shows exactly what was measured, or nothing.
  return running ? clock(Math.max(now - (startedAt ?? first), measured ?? 0)) : measured === undefined ? undefined : clock(measured);
}

function ActivityBody({ activity: a }: { activity: Activity }) {
  return <div className="live-body">
    {a.kind === 'command' && a.subtitle && <pre className="command">{'$ ' + cleanText(a.subtitle)}</pre>}
    {a.children?.map(child => <div className="live-step" key={child.key}>
      {child.status === 'done' ? <CircleCheck/> : child.status === 'error' ? <CircleX className="unsuccessful"/> :
        child.status === 'running' ? <CircleDashed className="working"/> : <Circle/>}
      <span>{child.title}</span><small>{[child.phase, child.elapsedMs !== undefined && clock(child.elapsedMs)].filter(Boolean).join(' · ')}</small>
    </div>)}
    {a.output ? <pre>{a.output.truncated && t('… earlier output dropped') + '\n'}{cleanText(a.output.text)}</pre> :
      a.kind === 'command' && <small>{t(a.status === 'running' ? 'No output yet' : 'No output')}</small>}
  </div>;
}
function ActivityCard({ item, activity: a, dismiss }: { item: LiveItem; activity: Activity; dismiss: ReactNode }) {
  const [open, toggle] = useState(false);
  const elapsed = useElapsed(a.status === 'running', a.startedAtMs, a.elapsedMs);
  const tokens = a.tokens?.input ?? a.tokens?.output;
  const command = a.kind === 'command';
  // A command always opens: having written nothing yet is a fact about it.
  const expandable = command || !!a.children?.length || !!a.output;
  const facts = [t(activityLabel[a.kind] ?? 'Background activity'), elapsed, !command && a.subtitle,
    (a.agentsTotal ?? 0) > 1 && formatMessage('{done}/{total} agents', { done: a.agentsDone ?? 0, total: a.agentsTotal! }),
    tokens !== undefined && formatMessage('↓{count} tokens', { count: compactCount(tokens, true) }),
    a.toolCalls !== undefined && formatMessage('{count} tools', { count: a.toolCalls }),
    a.exitCode !== undefined && formatMessage('exit {code}', { code: a.exitCode })].filter(Boolean).join(' · ');
  const summary = <>{mark(item)}<span className="live-name"><span className="truncate">{cleanText(a.title)}</span>
    <small className="truncate">{facts}</small></span><Status phase={item.phase}/></>;
  return <section className="live-card">
    <div className="live-row">{expandable ?
      <button aria-expanded={open} onClick={() => toggle(!open)}>{summary}<ChevronDown className="turn"/></button> :
      <div>{summary}</div>}{dismiss}</div>
    {open && expandable && <ActivityBody activity={a}/>}
  </section>;
}

function useAction() {
  const [busy, set] = useState(false);
  const [problem, fail] = useState('');
  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    set(true);
    fail('');
    try { await action(); } catch (e) { fail(errorText(e)); } finally { set(false); }
  }
  return { busy, problem, run };
}

function GoalCard({ item, goal, conversation, writable, command, dismiss }: {
  item: LiveItem; goal: Goal; conversation: Conversation; writable: boolean; command?: string; dismiss: ReactNode;
}) {
  const active = goal.status === 'active';
  const elapsed = useElapsed(active && goal.startedAt !== undefined, goal.startedAt, goal.elapsedMs);
  const [draft, edit] = useState<string>();
  const { busy, problem, run } = useAction();
  const act = (args: string) => run(() => conversation.act({ kind: 'command', name: command, args }));
  return <section className="live-card">
    <div className="live-row"><div>{mark(item)}<span className="live-name"><span>{goal.title || t('Current goal')}</span>
      <small>{[t(active ? 'Pursuing goal' : goal.status === 'paused' ? 'Goal paused' : 'Goal blocked'), elapsed, goal.detail]
        .filter(Boolean).join(' · ')}</small></span><Status phase={item.phase}/></div>{dismiss}</div>
    {writable && command && <div className="live-body">{draft !== undefined ?
      <form className="bar" onSubmit={e => { e.preventDefault(); const text = draft.trim(); if (text) void act('set ' + text).then(() => edit(undefined)); }}>
        <input autoFocus aria-label={t('Objective')} value={draft} onChange={e => edit(e.target.value)}/>
        <button type="button" onClick={() => edit(undefined)}>{t('Cancel')}</button>
        <button className="primary" disabled={busy || !draft.trim()}>{t('Save')}</button></form> :
      <div className="live-actions"><button disabled={busy} onClick={() => act(active ? 'pause' : 'resume')}>{t(active ? 'Pause' : 'Resume')}</button>
        <button disabled={busy} onClick={() => edit(goal.title ?? '')}>{t('Edit')}</button>
        <button disabled={busy} onClick={() => act('clear')}>{t('Clear')}</button></div>}</div>}
    {problem && <p role="alert">{problem}</p>}
  </section>;
}

const stepMark = { open: <Circle/>, 'in-progress': <CircleDashed className="working"/>, done: <CircleCheck/>, cancelled: <CircleX/> };
function TaskCard({ item, list, conversation, writable, dismiss }: {
  item: LiveItem; list: TaskList; conversation: Conversation; writable: boolean; dismiss: ReactNode;
}) {
  const [open, toggle] = useState(list.status === 'running');
  const [draft, edit] = useState<string>();
  const { busy, problem, run } = useAction();
  const plan = list.semantic;
  const settled = plan?.state === 'completed' || plan?.state === 'exited';
  const act = (action: PlanAction, text?: string) => run(() => conversation.act({ kind: 'plan-action', action,
    planKey: plan!.planKey, planRevision: plan!.revision, ...(text && { text }) }));
  const doing = list.items.filter(i => i.status === 'in-progress').length;
  const counts = { total: list.items.length, done: item.done ?? 0, running: doing };
  return <section className="live-card">
    <div className="live-row"><button aria-expanded={open} onClick={() => toggle(!open)}>{mark(item)}
      <span className="live-name"><span className="truncate">{list.title || t(plan ? 'Plan' : 'Tasks')}</span>
        <small>{formatMessage(doing ? '{total} tasks · {done} done · {running} in progress' : '{total} tasks · {done} done', counts)}</small></span>
      <Status phase={item.phase}/><ChevronDown className="turn"/></button>{dismiss}</div>
    {open && <div className="live-body">
      {list.items.map((task, i) => <div className={'live-step ' + task.status} key={task.id ?? i}>{stepMark[task.status] ?? <Circle/>}
        <span>{task.title}{task.detail && <small>{task.detail}</small>}</span></div>)}
      {!list.items.length && <small>{t('No tasks reported.')}</small>}
      {plan && !settled && writable && (draft !== undefined ?
        <form onSubmit={e => { e.preventDefault(); const text = draft.trim(); if (text) void act('edit', text).then(() => edit(undefined)); }}>
          <textarea autoFocus rows={3} maxLength={20000} aria-label={t('Revise plan')} placeholder={t('Describe the changes you want')}
            value={draft} onChange={e => edit(e.target.value)}/>
          <div className="live-actions"><button type="button" onClick={() => edit(undefined)}>{t('Cancel')}</button>
            <button className="primary" disabled={busy || !draft.trim()}>{t('Send revision')}</button></div></form> :
        <div className="live-actions">
          {plan.actions.approve && <button className="primary" disabled={busy} onClick={() => act('approve')}><Check/>{t('Approve')}</button>}
          {plan.actions.edit && <button disabled={busy} onClick={() => edit('')}>{t('Revise')}</button>}
          {plan.actions.exit && <button disabled={busy} onClick={() => act('exit')}>{t('Exit plan')}</button>}
        </div>)}
    </div>}
    {problem && <p role="alert">{problem}</p>}
  </section>;
}

function TurnNotices({ compact, retryDetail }: Snapshot['live']) {
  const elapsed = useElapsed(!!compact, compact?.startedAt);
  const summary = tr('compactionProgress');
  // Keep the live regions mounted and the ticking clock outside them.
  return <>
    <div className="live-row turn-notice">
      <div role="status">{compact && <><FoldVertical/><span className="truncate" title={summary}>{summary}</span></>}</div>
      {compact && <small role="timer">{elapsed}</small>}
    </div>
    <div className="live-row turn-notice">
      <div role="status">{retryDetail && <><RefreshCw/><span className="truncate">{tr('sessionOpenCodeRetrying')}</span>
        <small className="truncate spacer" title={retryDetail}>{retryDetail}</small></>}</div>
    </div>
  </>;
}

const dismissalLimit = 256;
// Work that is happening now stays above the conversation, however far the
// reader scrolls. One strip stands for all of it and opens into the cards.
export function LiveBand({ account, state, conversation }: { account: string; state: Snapshot; conversation: Conversation }) {
  const key = account + ':dismissed:' + sessionKey(conversation.ref);
  const [dismissed, hide] = useState(() => load<Record<string, string>>(key, {}));
  const all = useMemo(() => liveItems(state.live), [state.live]);
  const items = all.filter(item => item.phase === 'needs-input' || dismissed[item.id] !== item.identity);
  const asking = items.some(item => item.phase === 'needs-input');
  const [open, toggle] = useState(asking);
  useEffect(() => { if (asking) toggle(true); }, [asking]);
  const [outcomes, unfold] = useState<boolean>();
  const front = items[0];
  const live = items.filter(item => !finished(item));
  const ended = items.filter(finished);
  const unfolded = outcomes ?? !live.length;
  function dismiss(list: LiveItem[]) {
    const next = Object.entries({ ...dismissed, ...Object.fromEntries(list.map(item => [item.id, item.identity])) }).slice(-dismissalLimit);
    hide(Object.fromEntries(next));
    save(key, Object.fromEntries(next));
  }
  const writable = state.compatible && state.status === 'Online' && state.session?.authority?.prompt === 'full';
  const goal = state.commands.find(c => c.name.replace(/^\//, '') === 'goal' && c.kind === 'action')?.name;
  const card = (item: LiveItem) => {
    const close = item.phase === 'needs-input' ? <span/> :
      <button className="dismiss" title={t('Dismiss')} aria-label={t('Dismiss')} onClick={() => dismiss([item])}><X/></button>;
    return item.kind === 'activity' ? <ActivityCard key={item.id} item={item} activity={item.value} dismiss={close}/> :
      item.kind === 'goal' ? <GoalCard key={item.id} item={item} goal={item.value} conversation={conversation}
        writable={writable} command={goal} dismiss={close}/> :
        <TaskCard key={item.id} item={item} list={item.value} conversation={conversation} writable={writable} dismiss={close}/>;
  };
  const kind = !front ? '' : front.kind === 'goal' ? 'Goal' : front.kind === 'tasks' ? front.value.semantic ? 'Plan' : 'Tasks' :
    front.value.kind === 'subagent' ? 'Activity' : activityLabel[front.value.kind] ?? 'Activity';
  return <section className="live-band" aria-label={front ? t('Activity') : undefined}>
    <TurnNotices {...state.live}/>
    {front && <div className="live-strip">
      <button aria-expanded={open} onClick={() => toggle(!open)}>{mark(front)}<strong>{t(kind)}</strong>
        {items.length > 1 ? counted.map(([phase, label]) => {
          const count = items.filter(item => item.phase === phase).length;
          return count > 0 && <span className={'phase ' + phase} key={phase}><i/>{formatMessage(label, { count })}</span>;
        }) : <Status phase={front.phase}/>}
        {!!front.total && <small>{front.done}/{front.total}</small>}
        <small className="truncate spacer">{front.title && cleanText(front.title)}</small><ChevronDown className="turn"/></button>
      {front.phase !== 'needs-input' && <button className="dismiss" title={t('Dismiss')} aria-label={t('Dismiss')}
        onClick={() => dismiss([front])}><X/></button>}
    </div>}
    {front && open && <div className="live-cards">
      {live.map(card)}
      {items.length === 1 ? ended.map(card) : !!ended.length && <>
        <div className="live-ended"><button aria-expanded={unfolded} onClick={() => unfold(!unfolded)}>
          <ChevronDown className="turn"/>{formatMessage('Finished · {count}', { count: ended.length })}</button>
          <button onClick={() => dismiss(ended)}>{t('Clear finished')}</button></div>
        {unfolded && ended.map(card)}</>}
    </div>}
  </section>;
}
