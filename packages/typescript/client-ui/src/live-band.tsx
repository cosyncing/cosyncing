import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, Bot, Check, ChevronDown, Circle, CircleCheck, CircleDashed, CircleX, FoldVertical, ListChecks, RefreshCw, Target, Terminal, Workflow, X } from 'lucide-react';
import type { PlanAction } from '@cosyncing/protocol';
import { type Activity, type Conversation, type Goal, type LiveItem, type Phase, type Snapshot, type TaskList,
  endedAt, errorText, finished, liveItems, sessionKey } from '@cosyncing/client-core';
import { load, save } from './common';
import { clock, compactCount, elapsed as spent, moment, period } from './counts';
import { formatMessage, t, tr } from './i18n';
import { cleanText } from './tool-output';

const phaseLabel: Record<Phase, string> = {
  'needs-input': 'Needs input', running: 'Running', paused: 'Paused', failed: 'Failed', done: 'Done',
};
const activityLabel = { command: 'Background command', workflow: 'Background workflow', subagent: 'Background agent' };

function mark(item: LiveItem) {
  if (item.kind === 'goal') return <Target/>;
  if (item.kind === 'tasks') return <ListChecks/>;
  const label = t(activityLabel[item.value.kind] ?? 'Background activity');
  const Icon = item.value.kind === 'command' ? Terminal : item.value.kind === 'workflow' ? Workflow : Bot;
  return <Icon role="img" aria-label={label}/>;
}
function Status({ phase, start, end }: { phase: Phase; start?: number; end?: number }) {
  return <span className={'phase ' + phase + (end ? ' dated' : '')} title={end ? period(start, end) : undefined}>
    {t(phaseLabel[phase])}{end && ' · ' + moment(end)}</span>;
}

// Tick only while something on screen is actually running.
function useNow(ticking: boolean, every = 1000) {
  const [now, set] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    set(Date.now());
    const timer = setInterval(() => { if (!document.hidden) set(Date.now()); }, every);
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
function ActivityCard({ item, activity: a, alone, dismiss, visit }: {
  item: LiveItem; activity: Activity; alone: boolean; dismiss: ReactNode; visit?(): void;
}) {
  const [open, toggle] = useState(alone);
  const elapsed = useElapsed(a.status === 'running', a.startedAtMs, a.elapsedMs);
  const tokens = a.tokens?.input ?? a.tokens?.output;
  const command = a.kind === 'command';
  // A command always opens: having written nothing yet is a fact about it.
  const expandable = command || !!a.children?.length || !!a.output;
  const facts = [!command && a.subtitle,
    (a.agentsTotal ?? 0) > 1 && formatMessage('{done}/{total} agents', { done: a.agentsDone ?? 0, total: a.agentsTotal! }),
    tokens !== undefined && formatMessage('↓{count} tokens', { count: compactCount(tokens, true) }),
    a.toolCalls !== undefined && formatMessage('{count} tools', { count: a.toolCalls }),
    a.exitCode !== undefined && formatMessage('exit {code}', { code: a.exitCode })].filter(Boolean).join(' · ');
  const summary = <>{mark(item)}<span className="live-name"><span className="truncate" title={cleanText(a.title)}>{cleanText(a.title)}</span>
    <small className="truncate">{facts}</small></span>{finished(item) && <Status phase={item.phase} start={a.startedAtMs} end={endedAt(a)}/>}<small className="live-time">{elapsed}</small></>;
  return <section className="live-card">
    <div className="live-row">{expandable ?
      <button aria-expanded={open} onClick={() => toggle(!open)}>{summary}<ChevronDown className="turn"/></button> :
      <div>{summary}</div>}{visit && <button title={t('Open session')} onClick={visit}><ArrowUpRight/></button>}{dismiss}</div>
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
    <div className="turn-notice">
      <div role="status">{compact && <><FoldVertical/><span className="truncate" title={summary}>{summary}</span></>}</div>
      {compact && <small role="timer">{elapsed}</small>}
    </div>
    <div className="turn-notice">
      <div role="status">{retryDetail && <><RefreshCw/><span className="truncate">{tr('sessionOpenCodeRetrying')}</span>
        <small className="truncate spacer" title={retryDetail}>{retryDetail}</small></>}</div>
    </div>
  </>;
}

// Whole minutes: next to the message box nothing should move every second.
function Age({ start }: { start: number }) {
  const minutes = Math.floor((useNow(true, 20000) - start) / 60000);
  return minutes > 0 ? <small>{spent(minutes * 60000)}</small> : null;
}

// Everything of one kind, as one button.
type Part = { id: string; items: LiveItem[]; many?: string };
function partsOf(items: LiveItem[]): Part[] {
  const live = items.filter(item => item.phase !== 'needs-input' && !finished(item));
  const command = (item: LiveItem) => item.kind === 'activity' && item.value.kind === 'command';
  return [...live.filter(item => item.kind !== 'activity').map(item => ({ id: item.id, items: [item] })),
    { id: 'agents', items: live.filter(item => item.kind === 'activity' && !command(item)), many: '{count} agents' },
    { id: 'commands', items: live.filter(command), many: '{count} commands' },
    { id: 'ended', items: items.filter(finished) }].filter(part => part.items.length);
}
function PartLabel({ part: { id, items, many } }: { part: Part }) {
  const [item] = items as [LiveItem];
  if (id === 'ended') {
    const failed = items.filter(item => item.phase === 'failed').length, done = items.length - failed;
    return <>{!!failed && <span className="failed"><CircleX/>{formatMessage('{count} failed', { count: failed })}</span>}
      {!!done && <span><CircleCheck/>{formatMessage('{count} done', { count: done })}</span>}</>;
  }
  const start = item.kind === 'activity' ? item.value.startedAtMs : item.kind === 'goal' ? item.value.startedAt : undefined;
  return <>{mark(item)}{items.length > 1 ? <span>{formatMessage(many!, { count: items.length })}</span> : <>
    <span className="truncate">{item.title ? cleanText(item.title) : t(item.kind === 'goal' ? 'Current goal' : 'Tasks')}</span>
    {!!item.total && <small>{item.done}/{item.total}</small>}
    {item.phase === 'paused' ? <Status phase="paused"/> : start !== undefined && <Age start={start}/>}</>}</>;
}

const dismissalLimit = 256;
// Work that is happening now stands on top of the message box, one button for
// each kind. A panel opens upward from it, so the conversation never moves.
// What waits for an answer is shown in full.
export function LiveBand({ account, state, conversation, visit }: {
  account: string; state: Snapshot; conversation: Conversation; visit(agent: Activity): (() => void) | undefined;
}) {
  const key = account + ':dismissed:' + sessionKey(conversation.ref);
  const [dismissed, hide] = useState(() => load<Record<string, string>>(key, {}));
  const all = useMemo(() => liveItems(state.live), [state.live]);
  const items = all.filter(item => item.phase === 'needs-input' || dismissed[item.id] !== item.identity);
  const parts = partsOf(items);
  const [open, show] = useState<string>();
  const shown = parts.find(part => part.id === open);
  const root = useRef<HTMLElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!shown) return;
    const outside = (e: PointerEvent) => { if (!root.current!.contains(e.target as Node)) show(undefined); };
    const leave = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      if (root.current!.contains(document.activeElement)) root.current!.querySelector<HTMLElement>('[aria-haspopup][aria-expanded=true]')?.focus();
      show(undefined);
    };
    document.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', leave, true);
    return () => { document.removeEventListener('pointerdown', outside); window.removeEventListener('keydown', leave, true); };
  }, [!shown]);
  useLayoutEffect(() => {
    const el = panel.current;
    if (!el) return;
    const line = el.parentElement!;
    const from = line.querySelector<HTMLElement>('[aria-haspopup][aria-expanded=true]')!.offsetLeft;
    el.style.left = Math.max(0, Math.min(from, line.clientWidth - el.offsetWidth)) + 'px';
  }, [open, !shown]);
  function dismiss(list: LiveItem[]) {
    const next = Object.entries({ ...dismissed, ...Object.fromEntries(list.map(item => [item.id, item.identity])) }).slice(-dismissalLimit);
    hide(Object.fromEntries(next));
    save(key, Object.fromEntries(next));
  }
  const writable = state.compatible && state.status === 'Online' && state.session?.authority?.prompt === 'full';
  const goal = state.commands.find(c => c.name.replace(/^\//, '') === 'goal' && c.kind === 'action')?.name;
  const card = (item: LiveItem, _: number, list: LiveItem[]) => {
    const close = item.phase !== 'needs-input' &&
      <button className="dismiss" title={t('Dismiss')} aria-label={t('Dismiss')} onClick={() => dismiss([item])}><X/></button>;
    return item.kind === 'activity' ? <ActivityCard key={item.id} item={item} activity={item.value} alone={list.length === 1} dismiss={close}
        visit={item.value.kind === 'command' ? undefined : visit(item.value)}/> :
      item.kind === 'goal' ? <GoalCard key={item.id} item={item} goal={item.value} conversation={conversation}
        writable={writable} command={goal} dismiss={close}/> :
        <TaskCard key={item.id} item={item} list={item.value} conversation={conversation} writable={writable} dismiss={close}/>;
  };
  const asking = items.filter(item => item.phase === 'needs-input');
  return <section className="live-band" ref={root} aria-label={items.length ? t('Activity') : undefined}><div>
    {!!asking.length && <div className="live-ask">{asking.map(card)}</div>}
    <div className="live-line"><TurnNotices {...state.live}/>
      {parts.map(part => <button key={part.id} data-part={part.id} aria-haspopup="dialog" aria-expanded={open === part.id}
        title={part.items.length > 1 ? undefined : cleanText(part.items[0]!.title ?? '')}
        onClick={() => show(open === part.id ? undefined : part.id)}><PartLabel part={part}/></button>)}</div>
    {shown && <div className="live-panel" ref={panel} key={shown.id}>{shown.items.map(card)}
      {shown.id === 'ended' && <div className="live-ended"><button onClick={() => { dismiss(shown.items); show(undefined); }}>{t('Clear finished')}</button></div>}</div>}
  </div></section>;
}
