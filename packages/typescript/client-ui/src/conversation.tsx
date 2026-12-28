import { t } from './i18n';
import { Count, elapsed } from './counts';
import { ToolAction, ToolGroup, toolRows } from './tool-activity';
import { StructuredValue } from './tool-output';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, ArrowUp, Check, ChevronDown, Copy, Paperclip, Quote, Send, Square, Volume2, X } from 'lucide-react';
import type { AgentMessage, ModelOption, PlanSemantic, PlanAction } from '@cosyncing/protocol';
import type { Client, Outgoing } from '@cosyncing/broker-client';
import { Conversation, errorText, newId, sessionKey, type Snapshot, type Row, words } from '@cosyncing/client-core';
import { measureInput, RichText, type Attachment } from './panels';
import { Dictation, readText, stopReading } from './voice';
import { load, save } from './common';
import { restoreFiles, retainFiles, attachFiles, stageFiles, type PendingFile } from './uploads';

type Request = Extract<AgentMessage, { type: 'permission-request' | 'question-request' }>;
function Decision({ message, conversation, enabled }: { message: Request; conversation: Conversation; enabled: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  async function submit(action: Outgoing) {
    if (disabled) return;
    setBusy(true);
    try { await conversation.act({ ...action, requestId: message.requestId }); }
    catch (e) { setBusy(false); fail(errorText(e)); }
  }
  function answer(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (message.type !== 'question-request') return;
    const data = new FormData(e.currentTarget);
    const answers = message.questions.map((q, i) => {
      const typed = String(data.get('text-' + i) || '').trim();
      const choices = data.getAll('answer-' + i);
      return typed ? q.multiple ? [...choices, typed] : [typed] : choices;
    });
    if (answers.some(a => !a.length)) { fail(t('Complete each answer before sending.')); return; }
    void submit({ kind: 'answer', answers });
  }
  const disabled = !enabled || busy || message.readOnly || message.blocking === false ||
    (message.type === 'question-request' && message.answerInTerminal);
  return <section className="decision" tabIndex={-1} data-decision={message.requestId}>
    <small>{disabled && !busy ? t('Read only') : busy ? t('Waiting for confirmation') : t('Needs your input')}</small>
    {message.type === 'permission-request' ? <>
      <h3>{message.title}</h3>{message.detail && <p>{message.detail}</p>}
      {message.inputPreview && <pre>{message.inputPreview}</pre>}
      {message.permissionMode && <small>{message.permissionMode}</small>}
      {message.releaseReason && <p>{message.releaseReason}</p>}
      <div className="bar">{(message.options?.length ? message.options : ['reject', 'approve']).map(decision =>
        <button key={decision} disabled={disabled} className={decision === 'approve' ? 'primary' : undefined}
          onClick={() => submit({ kind: 'approve', decision })}>
          {decision === 'approve' ? <><Check/>{t('Approve once')}</> : decision === 'approve-session' ?
            t('Allow for this session') : decision === 'reject' ? t('Reject') :
            decision === 'approve-rule' ? t('Allow by rule') : decision}</button>)}</div>
    </> : <form onSubmit={answer} onKeyDown={e => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === 'Enter' && !disabled) { e.preventDefault(); e.currentTarget.requestSubmit(); }
      if (/^[1-9]$/.test(e.key) && !(e.target instanceof HTMLTextAreaElement) &&
        !(e.target instanceof HTMLInputElement && ['text', 'number'].includes(e.target.type))) {
        e.currentTarget.querySelectorAll<HTMLInputElement>('input[type=radio], input[type=checkbox]')[+e.key - 1]?.click();
      }
    }}>{message.questions.map((q, i) => <fieldset disabled={disabled} key={i}>
      <legend>{q.question}</legend>
      {q.options.map(o => <label key={o.label}><input type={q.multiple ? 'checkbox' : 'radio'} value={o.label} name={'answer-' + i}/>
        {o.label} {o.description}</label>)}
      {q.freeText !== false && <input aria-label={t('Your answer')} name={'text-' + i} placeholder={t('Your answer')}
        type={q.kind === 'number' ? 'number' : 'text'} min={q.min} max={q.max} step={q.step}/>}
    </fieldset>)}<button disabled={disabled} className="primary">{t('Send answer')}</button>
      {message.answerInTerminal && <p>{t('Answer this question in the terminal.')}</p>}</form>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
const TextMessage = memo(function TextMessage({ message, quote }: { message: AgentMessage; quote: (text: string) => void }) {
  const text = words(message);
  const getText = () => window.getSelection()?.toString() || text;
  return <article className={message.type === 'user-message' ? 'mine' : 'reply'}>
    {message.type === 'user-message' ? <div>{message.queued && <small>{t('Queued')} · </small>}{text}</div> : <RichText source={text}/>}
    {'bodyTruncated' in message && message.bodyTruncated && <small>{t('Message shortened by server')}</small>}
    <div className="row-actions">
      <button title={t('Copy Markdown')} onClick={() => navigator.clipboard.writeText(getText())}><Copy/></button>
      <button title={t('Quote')} onClick={() => quote(getText())}><Quote/></button>
      {'speechSynthesis' in window && <button title={t('Read aloud or stop')} onClick={() => {
        if (speechSynthesis.speaking) stopReading();
        else readText(getText());
      }}><Volume2/></button>}
    </div>
  </article>;
});
function PlanControls({ plan, conversation }: { plan: PlanSemantic; conversation: Conversation }) {
  const [busy, setBusy] = useState(false);
  const [comment, edit] = useState('');
  const [result, say] = useState('');
  async function act(action: PlanAction) {
    if (busy || !plan.actions[action] || (action === 'edit' && !comment.trim())) return;
    if (action !== 'edit' && !confirm(action === 'approve' ? t('Approve this plan and continue?') : t('Exit this plan?'))) return;
    setBusy(true);
    try {
      await conversation.act({ kind: 'plan-action', action, planKey: plan.planKey, planRevision: plan.revision,
        ...(action === 'edit' && { text: comment.trim() }) });
      say(t('Sent. Waiting for the agent to update this plan.'));
    } catch (e) { say(errorText(e)); setBusy(false); }
  }
  if (plan.state === 'completed' || plan.state === 'exited') return null;
  return <section>{plan.actions.edit && <textarea aria-label={t('Plan feedback')} value={comment} disabled={busy}
    maxLength={20000} onChange={e => edit(e.target.value)}/>}
    <div className="bar">{(['edit', 'exit', 'approve'] as const).map(action => plan.actions[action] &&
      <button key={action} disabled={busy || action === 'edit' && !comment.trim()} onClick={() => act(action)}>
        {{ approve: t('Approve plan'), exit: t('Exit plan'), edit: t('Request changes') }[action]}</button>)}</div>
    {result && <p role="status">{result}</p>}</section>;
}
function Detail({ m, openFile, writer }: { m: AgentMessage; openFile: (path: string, file?: Attachment) => void; writer?: Conversation }) {
  switch (m.type) {
    case 'permission-resolved': return <><small>{t('Permission')} · {m.decision}</small> <small>{m.decidedBy} {m.releaseReason}</small></>;
    case 'question-resolved': return <><small>{t('Question resolved')}</small> <small>{m.decidedBy} {m.releaseReason}</small>
      {m.answers?.map((row, i) => <p key={i}>{row.join(', ')}</p>)}</>;
    case 'agent-activity': return m.status === 'retired' ? null : <details>
      <summary>{m.title} · {m.status}{m.agentsTotal !== undefined && ` · ${m.agentsDone ?? 0}/${m.agentsTotal}`}</summary>
      {m.subtitle && <p>{m.subtitle}</p>}
      {m.children?.map(child => <p key={child.key}>{child.title} · {child.status} {child.phase}</p>)}
      {m.output && <pre>{m.output.truncated && '…\n'}{m.output.text}</pre>}
      {m.exitCode !== undefined && <small>{t('Exit code')} {m.exitCode}</small>}</details>;
    case 'goal-state': return m.status === 'cleared' || m.status === 'active' ? null :
      <small>{m.title} · {m.status} {m.detail}</small>;
    case 'run-summary': return <small className="run-summary">{m.origin === 'background' && t('Background') + ' · '}
      {t({ running: 'Working', done: 'Done', error: 'Failed', cancelled: 'Cancelled' }[m.status])}
      {m.totalRuntimeMs !== undefined && ' · ' + elapsed(m.totalRuntimeMs)}
      {m.tokens?.output !== undefined && <> · <Count session value={m.tokens.output}/> {t('tokens')}</>}</small>;
    case 'task-list-state': return m.status === 'cleared' ? null : <details open={m.status === 'running'}>
      <summary>{m.title ?? 'Tasks'} · {m.items.filter(i => i.status === 'done').length}/{m.items.length}</summary>
      {m.items.map((item, i) => <p key={item.id ?? i}><small>{item.status} </small>{item.title} {item.detail}</p>)}
      {writer && m.semantic && <PlanControls key={m.semantic.revision} conversation={writer} plan={m.semantic}/>}</details>;
    case 'notice': case 'error': return <p role="status">{m.message}</p>;
    case 'fs-edit': return <details><summary>{m.path}</summary><pre>{m.diff ?? m.description}</pre></details>;
    case 'file-artifact': return <button disabled={!!m.removedAt || !m.fetchUrl}
      onClick={() => openFile(m.name, m)}><Paperclip/>{m.name}{m.removedAt ? ' · Removed' : ''}</button>;
    case 'thinking': return <details><summary>{t('Thinking')}</summary><pre>{words(m)}</pre></details>;
    case 'event': return <details className="tool-output"><summary>{m.name.replaceAll('-', ' ')}</summary>
      {m.payload != null && <StructuredValue value={m.payload}/>}</details>;
    case 'history-reset': return m.notice ? <small>{m.notice}</small> : null;
    default: return null;
  }
}
type Mode = 'full' | 'concise' | 'answers';
function displayRows(rows: Row[], mode: Mode, target?: string) {
  const answers = new Set<string>();
  if (mode === 'answers') {
    let tail: string | undefined;
    for (const { key, message: m } of rows) {
      if (m.type === 'user-message' && !m.queued && !m.steeringId) {
        if (tail) answers.add(tail);
        tail = undefined;
      } else if (m.type === 'model-output') tail = key;
      else if (m.type === 'run-summary' && m.assistantMessageKey) {
        answers.add(JSON.stringify(['model-output', m.assistantMessageKey]));
      }
    }
    if (tail) answers.add(tail);
  }
  const settled = new Set(rows.flatMap(({ message: m }) => m.type === 'permission-resolved' ||
    m.type === 'question-resolved' ? [m.requestId] : []));
  const visible = rows.filter(({ message: m, key }) => {
    if (m.type === 'goal-state' && (m.status === 'active' || m.status === 'cleared') ||
        m.type === 'task-list-state' && m.status === 'cleared' ||
        m.type === 'agent-activity' && m.status === 'retired') return false;
    if (m.type === 'permission-request' || m.type === 'question-request') return !settled.has(m.requestId);
    if (m.type === 'status' || m.type === 'metadata-update' || m.type === 'token-count' || m.type === 'terminal-output') return false;
    if (m.type === 'tool-result' && m.pending) return false;
    if (key === target) return true;
    if (mode === 'answers' && m.type === 'model-output' && !answers.has(key)) return false;
    if (mode !== 'full' && m.type === 'thinking') return false;
    if (m.type === 'run-summary' && m.turnContinues && m.status === 'done') return false;
    return true;
  });
  return toolRows(visible, mode === 'full', target);
}
export function Transcript({ state, conversation, jump, openFile, quote, mode }: {
  state: Snapshot; conversation: Conversation; jump?: { key: string; text?: string }; openFile: (path: string, file?: Attachment) => void;
  quote: (text: string) => void; mode: Mode;
}) {
  const container = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const [away, setAway] = useState(false);
  const rows = useMemo(() => displayRows(state.rows, mode, jump?.key), [state.rows, mode, jump?.key]);
  const goals = state.rows.flatMap(({ message }) =>
    message.type === 'goal-state' && message.status === 'active' ? [message] : []);
  const list = useVirtualizer({
    count: rows.length, getScrollElement: () => container.current, estimateSize: () => 96,
    getItemKey: i => rows[i]!.key, overscan: 5,
  });
  const total = list.getTotalSize();
  const lastJump = useRef<{ key: string }>(undefined);
  useLayoutEffect(() => {
    if (jump && lastJump.current !== jump) {
      let i = rows.findIndex(r => r.key === jump.key);
      if (i < 0 && jump.text) i = rows.findIndex(r => words(r.message) === jump.text);
      if (i !== -1) {
        lastJump.current = jump;
        follow.current = false;
        list.scrollToIndex(i, { align: 'center' });
        requestAnimationFrame(() => {
          const decision = container.current?.querySelector<HTMLElement>('[data-index="' + i + '"] [data-decision]');
          (decision?.querySelector<HTMLInputElement>('input:enabled') ?? decision)?.focus({ preventScroll: true });
        });
      }
    } else if (follow.current && rows.length) list.scrollToIndex(rows.length - 1, { align: 'end' });
    else if (!state.newer && !state.paging && container.current) {
      // Opening a disclosure can grow the measured row without scrolling.
      // Keep the reader in place until the latest message is in view again.
      const el = container.current;
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      setAway(!follow.current);
    }
  }, [total, rows, jump, list]);
  const previous = useRef<{ key: string; top: number; newer: boolean } | null>(null);
  function page(newer = false) {
    const el = container.current;
    if (!el || state.paging || state.status !== 'Online') return;
    const top = el.scrollTop;
    const item = list.getVirtualItems().find(item => item.end >= top);
    if (item) previous.current = { key: rows[item.index]!.key, top: top - item.start, newer };
    follow.current = false;
    setAway(true);
    conversation.page(newer);
  }
  useLayoutEffect(() => {
    const anchor = previous.current;
    if (!anchor || state.paging) return;
    previous.current = null;
    const position = rows.findIndex(r => r.key === anchor.key);
    if (position >= 0) {
      const offset = list.getOffsetForIndex(position, 'start');
      if (offset) list.scrollToOffset(offset[0] + anchor.top);
    } else if (rows.length) {
      list.scrollToIndex(anchor.newer ? 0 : rows.length - 1, { align: anchor.newer ? 'start' : 'end' });
    }
  }, [state.paging, rows, list]);
  return <>{goals.map(goal => <div key={goal.key ?? 'current'} className="bar notice"><strong>{goal.title || t('Current goal')}</strong>
    <small>{goal.detail}</small></div>)}<div className="transcript-wrap">
    {(state.older || state.newer || state.interrupted) && <div className="earlier bar">
      {state.older && <button disabled={!!state.paging} onClick={() => page()}><ArrowUp/>{t('Earlier messages')}</button>}
      {state.newer && <button disabled={!!state.paging} onClick={() => page(true)}><ArrowDown/>{t('Later messages')}</button>}
      {state.interrupted && <button onClick={() => { follow.current = true; conversation.open(); }}>{t('Partial history · Return to latest')}</button>}
      {state.paging && <small role="status">{t('Loading…')}</small>}
    </div>}
    <div className="transcript" ref={container} onClickCapture={e => {
      if ((e.target as Element).closest('summary, .tool-output button')) follow.current = false;
    }} onScroll={e => {
      const el = e.currentTarget;
      follow.current = !state.newer && !state.paging && el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      setAway(!follow.current);
      if (state.older && !previous.current && !state.paging && !state.feedback && el.scrollTop < 80 &&
        el.scrollHeight > el.clientHeight + 200 && !follow.current && !document.hidden && !jump) page();
    }}>
      {!rows.length && <div className="empty">{state.status === 'Online' ? t('No messages yet') : t(state.status)}</div>}
      <div className="paper" style={{ height: total }}>{list.getVirtualItems().map(item => {
        const { message: m, key, action, steps } = rows[item.index]!;
        return <div key={key} data-index={item.index} ref={list.measureElement}
          className={'row' + (jump?.key === key ? ' target' : '')} style={{ transform: `translateY(${item.start}px)` }}>
          {steps ? <ToolGroup steps={steps}/> : action ? <ToolAction key={jump?.key === key ? 'selected' : 'tool'}
            action={action} selected={jump?.key === key}/> :
            m.type === 'model-output' || m.type === 'user-message' ? <TextMessage message={m} quote={quote}/> :
            m.type === 'question-request' || m.type === 'permission-request' ? <Decision message={m} conversation={conversation}
              enabled={state.compatible && state.session?.authority?.canMutate === true}/> : <Detail m={m} openFile={openFile}
                writer={state.compatible && state.session?.authority?.prompt === 'full' ? conversation : undefined}/>}
        </div>;
      })}</div>
    </div>
    {away && <button className="tail" onClick={() => {
      follow.current = true;
      if (state.newer || state.interrupted) conversation.open();
      else list.scrollToIndex(rows.length - 1, { align: 'end' });
    }}><small>{state.rows.length}{state.total ? ' / ' + state.total : ''} {t('loaded')}</small><ArrowDown/>{t('Latest')}</button>}
  </div></>;
}

// Visiting a workspace page unmounts the editor (and stops dictation).
// Scope unsent choices to that live conversation. Never persist a permission
// override or carry it into another connection, account or session.
const choices = new WeakMap<Conversation, { model?: ModelOption; effort: string; speed: string; mode: string }>();

export function Composer({ account, conversation, client, state, quoted, dictate, desktop }: {
  desktop: boolean;
  dictate: import('@cosyncing/client-core').Host['dictate'];
  account: string; conversation: Conversation; state: Snapshot; client: Client; quoted?: { text: string };
}) {
  const key = account + ':draft:' + sessionKey(conversation.ref);
  const [text, setText] = useState(() => load(key, ''));
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [restoring, restore] = useState(true);
  const upload = useRef<AbortController>(undefined);
  const [error, fail] = useState('');
  const [busy, setBusy] = useState(false);
  const [selection, select] = useState(() => choices.get(conversation) ?? { effort: '', speed: '', mode: '', model: undefined });
  const { model, effort, speed, mode } = selection;
  function choose(next: Partial<typeof selection>) {
    const value = { ...selection, ...next };
    choices.set(conversation, value);
    select(value);
  }
  const [conflict, setConflict] = useState(false);
  const prompt = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pending = useRef(new Set<string>());
  const editing = useRef(!!text);
  const allowed = state.compatible && state.session?.authority?.prompt === 'full';
  const rev = useRef(0);
  const lastQuote = useRef(quoted);
  const current = useRef(text);
  useEffect(() => {
    if (!allowed) {
      clearTimeout(timer.current);
      upload.current?.abort(Error(t('Upload paused. Send to resume.')));
    }
  }, [allowed]);
  function edit(value: string, local = true) {
    setText(value);
    current.current = value;
    save(key, value);
    editing.current = local;
    clearTimeout(timer.current);
    if (!allowed || !local) return;
    const attachment = conversation.attachment;
    timer.current = setTimeout(() => {
      if (attachment !== conversation.attachment || !conversation.snapshot().session?.authority?.canMutate) return;
      const updateId = newId();
      if (pending.current.size >= 32) pending.current.delete(pending.current.values().next().value!);
      pending.current.add(updateId);
      try { conversation.send({ kind: 'draft', text: value, baseRevision: rev.current, updateId }); }
      catch (e) { fail(errorText(e)); }
    }, 350);
  }
  useEffect(() => {
    let active = true;
    void restoreFiles(key).then(files => { if (active) setFiles(files); }, e => fail(errorText(e)))
      .finally(() => { if (active) restore(false); });
    return () => { active = false; clearTimeout(timer.current); upload.current?.abort(); };
  }, []);
  useEffect(() => {
    if (quoted && lastQuote.current !== quoted) {
      lastQuote.current = quoted;
      edit((text ? text + '\n\n' : '') + quoted.text.split('\n').map(s => '> ' + s).join('\n') + '\n\n');
      prompt.current?.focus();
    }
  }, [quoted]);
  useEffect(() => {
    const draft = state.draft;
    if (!draft || draft.revision < rev.current) return;
    rev.current = draft.revision;
    if (draft.updateId && pending.current.delete(draft.updateId)) {
      if (draft.text === current.current) editing.current = false;
      return;
    }
    if (draft.text === current.current) { editing.current = false; setConflict(false); return; }
    if (editing.current || current.current && !draft.text) { clearTimeout(timer.current); setConflict(true); }
    else edit(draft.text, false);
  }, [state.draft]);
  const [progress, update] = useState('');
  async function submit() {
    if (busy || restoring || !allowed || conflict || !(text.trim() || files.length)) return;
    setBusy(true);
    fail('');
    clearTimeout(timer.current);
    try {
      const attachment = conversation.attachment;
      upload.current = new AbortController();
      const staged = await stageFiles(key, client, conversation.ref, files, upload.current.signal, update);
      upload.current.signal.throwIfAborted();
      if (attachment !== conversation.attachment) throw Error(t('Upload paused. Send to resume.'));
      update('');
      const [token, ...args] = text.trim().split(/\s+/);
      const command = state.commands.find(c => '/' + c.name === token);
      const overrides = { permissionMode: mode || undefined,
        model: model && { providerID: model.providerID, modelID: model.modelID, variant: model.variant,
          reasoningEffort: effort || undefined, serviceTier: speed || undefined } };
      const reply = await conversation.act(command && !files.length ? { kind: 'command', name: command.name,
        args: args.length ? text.trim().slice(command.name.length + 1).trimStart() : undefined, ...overrides } :
        { kind: 'prompt', text, files: staged.length ? staged : undefined,
          ...overrides, draftRevision: rev.current });
      if (current.current === text) {
        edit('', false);
        setConflict(false);
        if (reply.draftCleared === false || command && !files.length) {
          const baseRevision = reply.draftCleared === false ? reply.draftRevision :
            state.draft?.text === text ? state.draft.revision : undefined;
          if (baseRevision !== undefined) {
            const updateId = newId();
            pending.current.add(updateId);
            try { conversation.send({ kind: 'draft', text: '', baseRevision, updateId }); }
            catch { fail(t('Sent. Check the remote draft before sending anything else.')); }
          } else if (reply.draftCleared === false) fail(t('Sent. The remote draft is still present.'));
        }
      }
      if (files.length) replace([]);
    } catch (e) { fail(errorText(e)); }
    finally { update(''); setBusy(false); prompt.current?.focus(); }
  }
  function replace(next: PendingFile[]) {
    setFiles(next);
    void retainFiles(key, next).catch(e => fail(errorText(e)));
  }
  function attach(list: FileList | null) {
    if (restoring || busy) return;
    try { replace(attachFiles(files, list)); } catch (e) { fail(errorText(e)); }
  }
  const stop = state.commands.find(c => c.name === 'stop' || c.name === 'interrupt');
  // Catalog frames carry new objects and can arrive in partial batches.
  // Keep the explicit selection visible even while its catalog reloads.
  const models = state.options?.models ?? [];
  const selected = model ? models.findIndex(m => m.providerID === model.providerID &&
    m.modelID === model.modelID && m.variant === model.variant) : -1;
  const modes = state.options?.modes ?? [];
  return <footer><section className="composer" onDragOver={e => e.preventDefault()}
    onDrop={e => { e.preventDefault(); if (!busy) attach(e.dataTransfer.files); }}>
    {conflict && <div role="alert">{t('Draft changed on another device.')}
      <button onClick={() => { setConflict(false); edit(text); }}>{t('Keep mine')}</button>
      <button onClick={() => { setConflict(false); edit(state.draft!.text, false); }}>{t('Use remote draft')}</button></div>}
    {error && <div role="alert">{error}<button onClick={() => fail('')}><X/></button></div>}
    {progress && <small>{progress}<button onClick={() => upload.current?.abort(Error(t('Upload paused. Send to resume.')))}>{t('Pause upload')}</button></small>}
    {files.map(({ file, uploadId }, i) => <button key={i} disabled={busy} onClick={() => {
      replace(files.filter((_, n) => n !== i));
      if (uploadId) void client.request('discard', { ...conversation.ref, uploadId }).catch(e => fail(errorText(e)));
    }}>{file.name}<X/></button>)}
    {text.startsWith('/') && state.commands.filter(c => c.name.startsWith(text.slice(1)) && text !== '/' + c.name).slice(0, 5)
      .map(command => <button key={command.name} onClick={() => edit('/' + command.name)}>/{command.name}</button>)}
    <textarea id="prompt" ref={prompt} value={text} rows={2} placeholder={allowed ? t('Message the agent…') : t('Draft a reply while observing…')} aria-label={t('Message')}
      onPaste={e => { if (!busy && e.clipboardData.files.length) { e.preventDefault(); attach(e.clipboardData.files); } }}
      onChange={e => { measureInput(e.timeStamp); edit(e.target.value); }} onKeyDown={e => {
        if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.nativeEvent.isComposing &&
            (!desktop || e.ctrlKey || e.metaKey)) { e.preventDefault(); void submit(); }
      }}/>
    <div className="bar"><input hidden multiple type="file" ref={picker} onChange={e => { attach(e.target.files); e.target.value = ''; }}/>
      <button title={t('Attach files')} disabled={busy || restoring} onClick={() => picker.current?.click()}><Paperclip/></button>
      <Dictation native={dictate} disabled={busy || conflict} fail={fail} append={value => {
        edit(current.current + (current.current && !/\s$/.test(current.current) ? ' ' : '') + value);
      }}/>
      {state.options?.agents?.length ? <select aria-label={t('Agent mode')} disabled={!allowed || busy} defaultValue="" onChange={e =>
        conversation.act({ kind: 'set-agent', agent: e.target.value }).catch(err => fail(errorText(err)))}>
        <option value="" disabled>{t('Agent')}</option>{state.options.agents.map(a => <option key={a.name}>{a.name}</option>)}</select> : null}
      {(models.length > 0 || model) && <select aria-label={t('Model')} value={model && selected < 0 ? -2 : selected}
        onChange={e => { choose({ model: models[+e.target.value], effort: '', speed: '' }); }}>
        <option value="-1">{state.session?.info.currentModel?.modelID || t('Model')}</option>
        {model && selected < 0 && <option disabled value="-2">{model.label}</option>}
        {models.map((m, i) => <option key={i} value={i}>{m.label}</option>)}</select>}
      {model?.reasoningEfforts?.length ? <select aria-label={t('Effort')} value={effort} onChange={e => choose({ effort: e.target.value })}>
        <option value="">{t('Effort')}</option>{model.reasoningEfforts.map(e => <option key={e.effort} value={e.effort}>{e.label}</option>)}</select> : null}
      {model?.serviceTiers?.length ? <select aria-label={t('Speed')} value={speed} onChange={e => choose({ speed: e.target.value })}>
        <option value="">{t('Speed')}</option>{model.serviceTiers.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}</select> : null}
      {modes.length || mode ? <select aria-label={t('Permission mode')} value={mode} onChange={e => choose({ mode: e.target.value })}>
        <option value="">{t('Mode')}</option>
        {mode && !modes.some(m => m.value === mode) && <option disabled value={mode}>{mode}</option>}
        {modes.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}</select> : null}
      <span className="spacer"/>
      {stop && state.session?.info.status === 'working' && <button title={t('Stop')} onClick={() =>
        conversation.act({ kind: 'command', name: stop.name }).catch(e => fail(errorText(e)))}><Square/></button>}
      <button className="primary" disabled={!allowed || restoring || busy || conflict || !(files.length || text.trim())}
        onClick={submit} title={t('Send prompt')} aria-label={t('Send prompt')}><Send/></button>
    </div></section></footer>;
}
