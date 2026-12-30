import { Middle, localPath } from './common';
import { useMemo, useState, type ReactNode } from 'react';
import { ArrowUp, Check, ChevronRight, Copy, FileText, Square } from 'lucide-react';
import type { Client, Outgoing } from '@cosyncing/broker-client';
import type { SessionInfo } from '@cosyncing/protocol';
import { errorText, type Conversation, type RosterNode, type Snapshot } from '@cosyncing/client-core';
import { resolvedRequests, sessionControls, type Mode } from './conversation';
import { Count, compactCount, elapsed } from './counts';
import { formatMessage, t, tr } from './i18n';
import { useElapsed } from './live-band';
import { ChangeCount, changedFiles, SessionActions } from './panels';
import { StatusMark } from './session-list';
import { money } from './usage';

function RunningTime({ start, measured, headline }: { start?: number; measured?: number; headline?: boolean }) {
  const duration = useElapsed(true, start, measured);
  return <span role="timer">{headline ? formatMessage('Working for {time}', { time: duration! }) : duration}</span>;
}

function timestamp(at: number) {
  const date = new Date(at);
  return date.toLocaleString(document.documentElement.lang, { hour: '2-digit', minute: '2-digit',
    ...(date.toDateString() !== new Date().toDateString() && { month: 'short', day: 'numeric', year: 'numeric' }) });
}

function sum(values: (number | undefined)[]) {
  const reported = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  return reported.length ? reported.reduce((a, b) => a + b) : undefined;
}

function partialHistory(state: Snapshot) {
  return state.older || state.newer || state.gap || state.interrupted || !state.loaded ||
    state.disk && state.disk.start < state.disk.stop;
}

function Figures({ state, tool }: { state: Snapshot; tool: string }) {
  const { runtime, sessionUsage, usage, rows } = state;
  const partial = partialHistory(state);
  const runs = rows.flatMap(({ message }) => message.type === 'run-summary' ? [message] : []);
  const turns = new Set(runs.filter(r => !r.turnContinues).map(r => r.turnId || r.key));
  function tokens(value?: Partial<Snapshot['sessionUsage']>) {
    if (!value) return;
    // Codex and explicitly inclusive readings already count cached input.
    return sum(tool === 'codex' || value.inputIncludesCacheSubsets ? [value.input, value.output] :
      [value.input, value.output, value.cacheRead, value.cacheWrite]);
  }
  const agent = runtime?.agentMs ?? (runtime?.totalMs === undefined ? sum(runs.map(r => r.agentRuntimeMs)) : undefined);
  const time = agent ?? runtime?.totalMs ?? sum(runs.map(r => r.totalRuntimeMs));
  const count = runtime?.turns ?? (turns.size || undefined);
  const total = tokens(sessionUsage);
  const loaded = sum(runs.map(r => tokens(r.tokens)));
  const cost = sum(runs.map(r => r.tokens?.cost));
  const figures = new Map<string, ReactNode[]>();
  function add(label: string, value: ReactNode, reported?: number, local?: number, detail?: string) {
    if (value == null) return;
    const title = reported === undefined && local === undefined ? t('Latest token report') :
      reported === undefined && partial ? t('In loaded messages') : t('This conversation');
    const group = figures.get(title) ?? [];
    group.push(<div key={label} title={detail}><dt>{label}</dt><dd>{value}</dd></div>);
    figures.set(title, group);
  }
  const latest = state.run?.tokens ?? usage;
  const amount = total ?? loaded ?? tokens(latest);
  const readings = total !== undefined ? [sessionUsage] : loaded !== undefined ? runs.map(r => r.tokens) : [latest];
  const parts = ([['input', 'Input'], ['output', 'Output'], ['cacheRead', 'Cache read'], ['cacheWrite', 'Cache write']] as const)
    .flatMap(([field, name]) => {
      const n = sum(readings.map(r => r?.[field]));
      return n === undefined ? [] : [t(name) + ' ' + n.toLocaleString(document.documentElement.lang)];
    }).join(' · ');
  const dollars = sessionUsage?.cost ?? cost ?? latest?.cost;
  add(tr('sessionDetailTelemetryTurns'), count?.toLocaleString(document.documentElement.lang), runtime?.turns, count);
  add(agent === undefined ? tr('sessionDetailTelemetryTotalRuntime') : t('Agent time'), time === undefined ? null : elapsed(time),
    agent === undefined ? runtime?.totalMs : runtime?.agentMs, time);
  add(t('Tokens'), amount === undefined ? null : <Count session value={amount}/>, total, loaded, parts);
  add(tr('sessionDetailTelemetryCost'), dollars === undefined ? null : money(dollars), sessionUsage?.cost, cost);
  return <>{[...figures].map(([label, cells]) => <section key={label}>
    <h3>{label}</h3><dl className="session-figures">{cells}</dl></section>)}</>;
}

function Subagents({ node, state, open }: { node?: RosterNode; state: Snapshot; open(key: string): void }) {
  const live = state.status === 'Online';
  const activities = new Map(state.live.activities.filter(a => a.kind === 'subagent').map(a => [a.key, a]));
  const agents = (node?.children ?? []).map<{
    key: string; title: string; linked: boolean; status: SessionInfo['status'] | 'failed'; start?: number; measured?: number;
  }>(({ session, status, key }) => {
    // Not every agent names a subagent's session and its live entry alike.
    const activity = activities.get('agent:' + (session.nativeId ?? session.id)) ??
      [...activities.values()].find(a => a.title === session.title);
    if (activity) activities.delete(activity.key);
    return { key, title: session.title || session.id, linked: true, status,
      start: activity?.startedAtMs ?? (activity?.elapsedMs == null ? session.createdAt : undefined), measured: activity?.elapsedMs };
  });
  for (const a of activities.values()) agents.push({ key: a.key, title: a.title, linked: false,
    start: a.startedAtMs, measured: a.elapsedMs,
    status: a.status === 'running' ? 'working' : a.status === 'error' ? 'failed' : 'idle' });
  if (!agents.length) return null;
  const priority = { working: 0, 'needs-input': 1, idle: 2, failed: 2 };
  const running = live && agents.filter(a => a.status === 'working').length;
  return <section>
    <header><h3>{t('Subagents')}</h3>{!!running && <small>{tr('liveStateRunningCount', { count: running })}</small>}</header>
    {agents.sort((a, b) => priority[a.status] - priority[b.status]).slice(0, 3).map(a => {
      const done = a.status === 'idle' || a.status === 'failed';
      const row = <>{a.status === 'idle' ? <Check/> : <span>{(live || done) && <StatusMark status={a.status}/>}</span>}
        <span className="truncate" title={a.title}>{a.title}</span>
        <small>{done ? [t(a.status === 'failed' ? 'Failed' : 'Done'), a.measured != null && elapsed(a.measured)].filter(Boolean).join(' · ') :
          live && a.status === 'working' && (a.start != null || a.measured != null) ?
            <RunningTime start={a.start} measured={a.measured}/> : null}</small></>;
      const className = 'status-row' + (done || !live ? ' quiet' : '');
      return a.linked ? <button key={a.key} className={className} onClick={() => open(a.key)}>{row}</button> :
        <div className={className} key={a.key}>{row}</div>;
    })}
  </section>;
}

function Setting({ label, value, copy }: { label: string; value?: string; copy?: boolean }) {
  const [copied, show] = useState(false);
  const [error, fail] = useState('');
  if (!value) return null;
  const action = t('Copy') + ' · ' + label;
  return <div><dt>{label}</dt>
    <dd><Middle value={value}/></dd>
    {copy && <dd><button title={action} aria-label={action} onBlur={() => show(false)}
      onClick={() => navigator.clipboard.writeText(value).then(() => { show(true); fail(''); }, e => fail(errorText(e)))}>
      {copied ? <Check/> : <Copy/>}</button></dd>}
    {error && <dd role="alert">{error}</dd>}
  </div>;
}

export function StatusPanel({ client, conversation, session, state, waiting, node, server, mode, change, open, opened, review, question, fail }: {
  client: Client; conversation: Conversation; session?: SessionInfo; state: Snapshot; node?: RosterNode; server: string;
  // Until the first answer of the server only the session list tells the state.
  waiting?: { status?: SessionInfo['status']; text: string };
  mode?: Mode; change(mode?: Mode): void; open(key: string): void; opened(session: SessionInfo): void;
  review(path: string): void; question(key: string): void; fail(message: string): void;
}) {
  const { allowed, why, driveButton, stop, context, used, currentModel } = sessionControls(state, conversation, fail, session);
  const files = useMemo(() => changedFiles(state.rows), [state.rows]);
  const parent = node?.parent;
  const online = !waiting && state.status === 'Online';
  const enabled = online && state.compatible && state.session?.authority?.canMutate;
  const settled = resolvedRequests(state.rows);
  const pending = state.rows.find(({ message: m }) => (m.type === 'question-request' || m.type === 'permission-request') &&
    m.blocking !== false && !settled.has(m.requestId));
  // A working subagent keeps its parent working, as in the session list.
  const status = online ? pending ? 'needs-input' : node?.status ?? session?.status : waiting?.status;
  const reason = status && waiting ? waiting.text : online ? !allowed && why : state.status === 'Ended' ? state.refusal : state.feedback || state.refusal;
  const drive = session?.control?.drive;
  const compact = allowed && !state.live.compact && state.commands.find(c => c.name.replace(/^\//, '') === 'compact');
  const act = (action: Outgoing) => conversation.act(action).catch(e => fail(errorText(e)));
  const model = session?.currentModel;
  const speed = session?.currentServiceTier;
  const last = status === 'idle' && state.lastCompletedAt;
  return <div className={'status-panel' + (online || waiting?.status ? '' : ' stale')}>
    {parent && <button className="parent" onClick={() => open(parent.key)}><ArrowUp/>{t('Parent')}
      <span className="truncate" title={parent.session.title}>{parent.session.title || parent.session.id}</span></button>}
    <section className="now">
      <StatusMark status={status}/>
      <strong>{!online && !status ? waiting?.text ?? t(state.status) : status === 'needs-input' ? t('Waiting for you') :
        status === 'working' ? state.run?.startedAt ? <RunningTime start={state.run.startedAt} headline/> : t('Working') :
        waiting ? tr('sessionRosterStatusIdle') : allowed ? t('Ready') : tr('sessionControlObserving')}</strong>
      {!online ? state.status !== 'Connecting' && state.status !== 'Online' && <button className="outline" onClick={() => conversation.open()}>{t('Reconnect')}</button> :
        pending ? <button className="outline" onClick={() => question(pending.key)}>{tr('review')}</button> :
        driveButton ? driveButton :
        stop ? <button className="outline" onClick={stop}><Square/>{t('Stop')}</button> :
        session?.status === 'idle' && enabled && drive?.state === 'driving' && drive.handoffAvailable !== false &&
          <button className="outline" onClick={() => { if (confirm(t('Hand control back to the terminal?'))) void act({ kind: 'handoff' }); }}>{t('Hand back to terminal')}</button>}
      {reason ? <small>{reason}</small> : last ? <small>{tr('sessionTurnFinishedAt', { time: timestamp(last) })}</small> : null}
    </section>
    {context && <section className="status-context">
      <header><h3>{tr('transcriptContextLabel')}</h3><small>{used === undefined ? <Count session value={context.used}/> :
        formatMessage('{used} of {max} · {percent}%', { used: compactCount(context.used, true),
          max: compactCount(context.max!, true), percent: used })}</small></header>
      {used !== undefined && <meter aria-label={tr('sessionDetailTelemetryContextUsed')} min={0} max={100} value={used}
        data-low={used >= 80 ? 'low' : undefined}/>}
      {compact && <button onClick={() => act({ kind: 'command', name: compact.name })}>{t('Compact now')}</button>}
    </section>}
    <Figures state={state} tool={conversation.ref.tool}/>
    {!!files.size && <section>
      <header><h3>{t('Files changed')}</h3><small>{files.size}</small>
        <button onClick={() => review('')}>{tr('review')}<ChevronRight/></button></header>
      {partialHistory(state) && <small>{t('In loaded messages')}</small>}
      {[...files].slice(0, 6).map(([path, file]) => {
        const local = localPath(path, session?.cwd);
        const i = Math.max(local.lastIndexOf('/'), local.lastIndexOf('\\'));
        return <button className="status-row" key={path} title={path} aria-label={local} onClick={() => review(path)}>
          <FileText/><span className="status-path"><Middle value={local.slice(i + 1)}/>{i > 0 && <small><Middle value={local.slice(0, i)}/></small>}</span>
          <ChangeCount {...file}/></button>;
      })}
      {files.size > 6 && <button onClick={() => review('')}>{formatMessage('{count} more', { count: files.size - 6 })}</button>}
    </section>}
    <Subagents node={node} state={state} open={open}/>
    <section><h3>{t('Setup')}</h3><dl className="setup">
      <Setting label={t('Model')} value={[model?.label || currentModel?.label || model?.modelID || session?.model,
        model?.reasoningEffort, speed === 'default' ? tr('speedStandard') :
          currentModel?.serviceTiers?.find(s => s.id === speed)?.label ?? speed].filter(Boolean).join(' · ')}/>
      <Setting label={t('Permissions')} value={state.options?.modes?.find(m => m.value === session?.currentMode)?.label || session?.currentMode}/>
      <Setting label={t('Agent')} value={[conversation.ref.tool, session?.currentAgent].filter(Boolean).join(' · ')}/>
      <Setting label={t('Folder')} value={session?.cwd} copy/>
      <Setting label={tr('storageServer')} value={server}/>
      {session?.createdAt != null && <Setting label={tr('sessionTurnTelemetryStartedLabel')} value={timestamp(session.createdAt)}/>}
      <Setting label={tr('sessionId')} value={node?.session.nativeId ?? session?.nativeId ?? conversation.ref.id} copy/>
      <Setting label={tr('sessionViewTerminal')} value={session?.terminalSyncHint?.command} copy/>
    </dl></section>
    <section className="transcript-mode"><h3>{t('Show')}</h3>
      <div className="segments scope" role="group" aria-label={t('Transcript')}>
        {([[undefined, 'Default', 'Use global setting'], ['full', 'Everything', 'Full detail'],
          ['concise', 'Fewer tools', 'Hide routine tools'], ['answers', 'Answers', 'Final answers']] as const).map(([key, label, help]) =>
          <button key={label} title={t(help)} aria-pressed={mode === key} onClick={() => change(key)}>{t(label)}</button>)}
      </div>
    </section>
    {online && session && <SessionActions client={client} conversation={conversation} session={session} opened={opened}
      disabled={enabled ? undefined : why || t('Read only')}/>}
  </div>;
}
