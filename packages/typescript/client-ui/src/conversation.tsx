import { t, tr } from './i18n';
import { clock, compactCount } from './counts';
import { ToolAction, ToolGroup, toolRows } from './tool-activity';
import { StructuredValue, Workspace } from './tool-output';
import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, ArrowUp, CalendarClock, Check, ChevronRight, Copy, CornerDownRight, FileText, LoaderCircle, MessagesSquare, Paperclip, Quote, Square, Volume2, X } from 'lucide-react';
import { CONTEXT_INJECTION_EVENT, PEER_MESSAGE_EVENT, STEERING_MESSAGE_EVENT, type AgentMessage, type ContextInjectionPayload,
  type ModelOption, type PeerMessagePayload, type SteeringMessagePayload } from '@cosyncing/protocol';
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
  const dismiss = message.type === 'question-request' && !message.answerInTerminal;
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
    </fieldset>)}<div className="bar"><button disabled={disabled} className="primary">{t('Send answer')}</button>
      {dismiss && <button type="button" disabled={disabled} onClick={() => submit({ kind: 'reject-question' })}>{t('Dismiss')}</button>}</div>
      {message.answerInTerminal && <p>{t('Answer this question in the terminal.')}</p>}</form>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
function FileCard({ file, open }: { file: Attachment; open: (file: Attachment) => void }) {
  return <button className="attachment" disabled={!!file.removedAt || !file.fetchUrl} onClick={() => open(file)}>
    <Paperclip/><span className="truncate">{file.name}</span>{file.removedAt ? ' · ' + t('Removed') : ''}</button>;
}
// Agents receive attached files as a list of paths after the prompt. Show the
// files instead. Copy still returns the message as it was sent.
const fileNote = /\s*Attached file\(s\) [—-] read them from these paths:\n((?:- .+ → `[^`\n]+`\n?)+)$/;
function splitFiles(text: string) {
  const note = fileNote.exec(text);
  return { body: note ? text.slice(0, note.index) : text,
    paths: note ? [...note[1]!.matchAll(/^- (.+?)(?: \([^()]*\))? → `([^`\n]+)`$/gm)].map(([, name, path]) => ({ name: name!, path: path! })) : [] };
}
const TextMessage = memo(function TextMessage({ message, files, open, quote }: {
  message: AgentMessage; files?: Attachment[]; open: (file: Attachment) => void; quote: (text: string) => void;
}) {
  const text = words(message);
  const { body, paths } = message.type === 'user-message' ? splitFiles(text) : { body: text, paths: [] };
  const workspace = useContext(Workspace);
  const getText = () => window.getSelection()?.toString() || text;
  return <article className={message.type === 'user-message' ? 'mine' + (message.queued ? ' queued' : '') : 'reply'}>
    {files && <div className="sent-files">{files.map(file => <FileCard key={file.artifactKey ?? file.path} file={file} open={open}/>)}</div>}
    {!files && paths.length > 0 && <div className="sent-files">{paths.map(file => <button className="attachment" key={file.path} title={file.path}
      onClick={() => workspace?.open(file.path)}><Paperclip/><span className="truncate">{file.name}</span></button>)}</div>}
    {message.type === 'user-message' ? (body || message.queued) && <div className="bubble">{body}{message.queued && <small>{t('Queued')}</small>}</div> : <RichText source={text}/>}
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
// A quiet row that names what arrived and opens into the whole text.
function Aside({ icon, title, source, text, truncated }: {
  icon: ReactNode; title: string; source?: string; text: string; truncated?: boolean;
}) {
  return <details className="tool-action aside"><summary>{icon}<span className="tool-name"><span>{title}</span>
    <small className="truncate">{text.trim().split('\n')[0]!.slice(0, 200)}</small></span><ChevronRight/></summary>
    <div className="tool-output">{source && <small>{source}</small>}<RichText source={text}/>
      {truncated && <small>{tr('transcriptContextTruncated')}</small>}</div></details>;
}
function NamedEvent({ name, payload }: { name: string; payload: unknown }) {
  if (name === CONTEXT_INJECTION_EVENT) {
    const value = payload as ContextInjectionPayload | undefined;
    return <Aside icon={<FileText/>} title={tr('transcriptContextLabel')} source={value?.source} text={value?.body ?? ''} truncated={value?.truncated}/>;
  }
  if (name === STEERING_MESSAGE_EVENT) {
    const value = payload as SteeringMessagePayload | undefined;
    return <Aside icon={<CornerDownRight/>} title={tr('transcriptSteeringLabel')} source={value?.source} text={value?.text ?? ''}/>;
  }
  if (name === PEER_MESSAGE_EVENT) {
    const value = payload as PeerMessagePayload | undefined;
    const from = value?.from ?? (value?.senderKind === 'session' ? tr('transcriptPeerAnotherSession') : tr('transcriptPeerSubagent'));
    return <Aside icon={<MessagesSquare/>} text={value?.body ?? ''} truncated={value?.truncated}
      title={value?.handback ? tr('transcriptPeerReportFrom', { name: from }) : tr('transcriptPeerMessageFrom', { name: from })}/>;
  }
  return <details className="tool-output"><summary>{name.replaceAll(/[-.]/g, ' ')}</summary>{payload != null && <StructuredValue value={payload}/>}</details>;
}
function TurnFooter({ m }: { m: Extract<AgentMessage, { type: 'run-summary' }> }) {
  const runtime = m.totalRuntimeMs ?? (m.startedAt && m.completedAt ? m.completedAt - m.startedAt : undefined);
  const at = m.completedAt && new Date(m.completedAt);
  const tokens = m.tokens?.output;
  return <small className={'run-summary ' + m.status}>{[
    m.status === 'error' ? t('Failed') : m.status === 'cancelled' ? t('Cancelled') : '',
    m.origin === 'background' && t('Background'),
    runtime !== undefined && tr('sessionTurnRanFor', { duration: clock(runtime) }),
    at && tr('sessionTurnFinishedAt', { time: at.toLocaleTimeString(document.documentElement.lang, { hour: 'numeric', minute: '2-digit' }) }),
    runtime === undefined && !at && m.status === 'done' && t('Done'),
  ].filter(Boolean).join(' · ')}{tokens !== undefined && m.status === 'done' && <> · <data value={tokens} title={tokens.toLocaleString(document.documentElement.lang)}>
    {compactCount(tokens, true)}</data> {t('tokens')}</>}</small>;
}
function Detail({ m, openFile }: { m: AgentMessage; openFile: (path: string, file?: Attachment) => void }) {
  switch (m.type) {
    case 'permission-resolved': return <small className="run-summary">{[t('Permission'), m.decision, m.decidedBy, m.releaseReason].filter(Boolean).join(' · ')}</small>;
    case 'question-resolved': {
      const answered = m.answers?.filter(row => row.length).map(row => row.join(', ')).join(' · ');
      const by = m.releaseReason ?? m.decidedBy;
      return <small className="run-summary">{answered ? t('Question resolved') + ' · ' + answered :
        by === 'band' ? tr('sessionQuestionClosedUnansweredInTerminal') : by === 'app' ? tr('sessionQuestionClosedUnansweredInApp') :
        t('Question resolved')}</small>;
    }
    case 'run-summary': return <TurnFooter m={m}/>;
    case 'notice': return <p className="aside-note">{m.message}</p>;
    case 'error': return <p role="alert">{m.message}</p>;
    case 'fs-edit': return <details><summary>{m.path}</summary><pre>{m.diff ?? m.description}</pre></details>;
    case 'file-artifact': return <div className={m.userMessageKey ? 'mine sent-files' : undefined}><FileCard file={m} open={file => openFile(file.name, file)}/></div>;
    case 'thinking': return <details className="aside"><summary>{t('Thinking')}</summary><pre>{words(m)}</pre></details>;
    case 'event': return <NamedEvent name={m.name} payload={m.payload}/>;
    case 'history-reset': return <p className="aside-note">{m.semantic?.kind === 'compaction' ? tr('sessionTranscriptCompactionComplete') :
      m.notice || tr('sessionTranscriptHistoryReloaded')}</p>;
    default: return null;
  }
}
export type Mode = 'full' | 'concise' | 'answers';
const isFile = (m: AgentMessage): m is Attachment => m.type === 'file-artifact';
// The order files arrive in is not the order of the conversation. Put each
// one with the message it belongs to. When that message is not loaded, the
// file waits in the Files panel instead of looking like a new delivery.
function placeFiles(rows: Row[]) {
  const sources = new Set(rows.map(({ message: m }) => m.type + ':' + ('callId' in m ? m.callId : 'key' in m ? m.key : '')));
  const placed = new Map<string, Row[]>();
  const rest = rows.filter(row => {
    const m = row.message;
    if (!isFile(m)) return true;
    const anchor = m.transcriptAnchor;
    const source = m.userMessageKey ? 'user-message:' + m.userMessageKey : anchor && 'key' in anchor ? anchor.type + ':' + anchor.key : undefined;
    if (!source) return anchor?.type !== 'unavailable';
    if (!sources.has(source)) return !!m.userMessageKey;
    placed.set(source, [...placed.get(source) ?? [], row]);
    return false;
  });
  if (!placed.size) return rest;
  return rest.flatMap((row): (Row & { files?: Attachment[] })[] => {
    const m = row.message;
    const files = placed.get(m.type + ':' + ('callId' in m ? m.callId : 'key' in m ? m.key : ''));
    return !files ? [row] : m.type === 'user-message' ? [{ ...row, files: files.map(file => file.message as Attachment) }] : [row, ...files];
  });
}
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
  const visible = placeFiles(rows).filter(({ message: m, key }) => {
    if (m.type === 'permission-request' || m.type === 'question-request') return !settled.has(m.requestId);
    if (m.type === 'terminal-output') return false;
    if (m.type === 'tool-result' && m.pending) return false;
    if (key === target) return true;
    if (mode === 'answers' && m.type === 'model-output' && !answers.has(key)) return false;
    if (mode !== 'full' && m.type === 'thinking') return false;
    if (m.type === 'run-summary' && m.turnContinues && m.status === 'done') return false;
    return true;
  });
  return toolRows(visible, mode === 'full', target);
}
// Where the reader left each conversation, for as long as it stays loaded.
const places = new WeakMap<Conversation, { key: string; top: number }>();
export function Transcript({ state, conversation, client, jump, openFile, quote, mode }: {
  client: Client; state: Snapshot; conversation: Conversation; jump?: { key: string; text?: string }; openFile: (path: string, file?: Attachment, line?: number) => void;
  quote: (text: string) => void; mode: Mode;
}) {
  const container = useRef<HTMLDivElement>(null);
  const place = useRef(places.get(conversation));
  const follow = useRef(!place.current);
  const [away, setAway] = useState(!!place.current);
  const rows = useMemo(() => displayRows(state.rows, mode, jump?.key), [state.rows, mode, jump?.key]);
  const list = useVirtualizer({
    count: rows.length, getScrollElement: () => container.current, estimateSize: () => 96,
    getItemKey: i => rows[i]!.key, overscan: 5,
  });
  const total = list.getTotalSize();
  const openCard = useRef((file: Attachment) => opener.current(file.name, file)).current;
  const opener = useRef(openFile);
  opener.current = openFile;
  const workspace = useMemo(() => ({ client, target: conversation.ref,
    open: (path: string, line?: number) => opener.current(path, undefined, line) }), [client, conversation]);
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
    } else if (place.current && rows.length) {
      const { key, top } = place.current;
      const at = rows.findIndex(r => r.key === key);
      place.current = undefined;
      const offset = at >= 0 && list.getOffsetForIndex(at, 'start');
      if (offset) list.scrollToOffset(offset[0] + top);
      else { follow.current = true; setAway(false); list.scrollToIndex(rows.length - 1, { align: 'end' }); }
    } else if (follow.current && rows.length) list.scrollToIndex(rows.length - 1, { align: 'end' });
    else if (!state.newer && !state.paging && container.current) {
      // Opening a disclosure can grow the measured row without scrolling.
      // Keep the reader in place until the latest message is in view again.
      const el = container.current;
      follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      setAway(!follow.current);
    }
  }, [total, rows, jump, list, state.outbox]);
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
  // Folded steps can leave a hundred messages shorter than the window. Fill
  // it from history, a few pages at most, without moving the reader.
  const filled = useRef(0);
  useEffect(() => {
    const el = container.current;
    if (!el || !state.loaded || !state.older || state.paging || state.newer || state.status !== 'Online' || jump ||
        !follow.current || filled.current >= 3 || total >= el.clientHeight) return;
    filled.current++;
    conversation.page();
  }, [total, state.loaded, state.older, state.paging, state.status]);
  return <div className="transcript-wrap">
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
      const top = follow.current ? undefined : list.getVirtualItems().find(item => item.end >= el.scrollTop);
      if (top) places.set(conversation, { key: rows[top.index]!.key, top: el.scrollTop - top.start });
      else places.delete(conversation);
      if (state.older && !previous.current && !state.paging && el.scrollTop < 80 &&
        el.scrollHeight > el.clientHeight + 200 && !follow.current && !document.hidden && !jump) page();
    }}>
      {!rows.length && (state.status === 'Failed' ? <div className="empty problem"><strong>{tr('sessionDetailBootstrapFailureTitle')}</strong>
          <p>{state.feedback}</p><button className="outline" onClick={() => conversation.open()}>{t('Retry')}</button></div> :
        state.occupied ? null : state.loaded ? <div className="empty">{t('No messages yet')}</div> :
        state.slow ? <div className="empty problem"><strong>{tr('sessionDetailBootstrapTimeoutTitle')}</strong>
          <p>{tr('sessionDetailBootstrapTimeoutBody')}</p><button className="outline" onClick={() => conversation.open()}>{t('Retry')}</button></div> :
        <div className="empty" role="status"><LoaderCircle className="spin"/>{state.status === 'Offline' ? tr('sessionControlReconnecting') :
          tr('sessionDetailBootstrapLoadingTitle')}</div>)}
      <Workspace.Provider value={workspace}><div className="paper" style={{ height: total }}>{list.getVirtualItems().map(item => {
        const { message: m, key, action, steps, files } = rows[item.index]!;
        return <div key={key} data-index={item.index} ref={list.measureElement}
          className={'row' + (jump?.key === key ? ' target' : '')} style={{ transform: `translateY(${item.start}px)` }}>
          {steps ? <ToolGroup steps={steps}/> : action ? <ToolAction key={jump?.key === key ? 'selected' : 'tool'}
            action={action} selected={jump?.key === key}/> :
            m.type === 'model-output' || m.type === 'user-message' ? <TextMessage message={m} files={files} open={openCard} quote={quote}/> :
            m.type === 'question-request' || m.type === 'permission-request' ? <Decision message={m} conversation={conversation}
              enabled={state.compatible && state.session?.authority?.canMutate === true}/> : <Detail m={m} openFile={openFile}/>}
        </div>;
      })}</div></Workspace.Provider>
      {state.outbox && !state.newer && <div className="paper"><article className="mine queued"><div className="bubble">{state.outbox.text}<small>{t('Sending…')}</small></div></article></div>}
    </div>
    {away && <button className="tail" onClick={() => {
      follow.current = true;
      if (state.newer || state.interrupted) conversation.open();
      else list.scrollToIndex(rows.length - 1, { align: 'end' });
    }}><ArrowDown/>{t('Latest')}</button>}
  </div>;
}

// One choice in the composer. It shows what the session runs now, and offers
// an unlisted current value by name without making it selectable.
function Pick({ label, name, value, chosen, options, change, disabled }: {
  label: string; name: string; value: string; chosen?: string; options: [string, string][]; change(value: string): void; disabled?: boolean;
}) {
  if (!options.length && !chosen) return null;
  const listed = options.some(([id]) => id === value);
  return <select aria-label={label} title={label} disabled={disabled} value={listed ? value : ''} onChange={e => change(e.target.value)}>
    {!listed && <option value="" disabled>{chosen || name}</option>}
    {options.map(([id, text]) => <option key={id} value={id}>{text}</option>)}</select>;
}

// Visiting a workspace page unmounts the editor (and stops dictation).
// Scope unsent choices to that live conversation. Never persist a permission
// override or carry it into another connection, account or session.
const choices = new WeakMap<Conversation, { model?: ModelOption; effort: string; speed: string; mode: string }>();

export function Composer({ account, conversation, client, state, quoted, dictate, desktop, schedule }: {
  desktop: boolean;
  dictate: import('@cosyncing/client-core').Host['dictate'];
  account: string; conversation: Conversation; state: Snapshot; client: Client; quoted?: { text: string }; schedule(): void;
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
    // An empty shared draft has nothing to lose. It is what remains after a
    // send, and the text here may never have reached the server.
    if (!draft.text) { setConflict(false); if (!editing.current) edit('', false); return; }
    if (editing.current) { clearTimeout(timer.current); setConflict(true); }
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
  const suggestions = !text.startsWith('/') ? [] : state.commands.filter(c =>
    c.name.toLowerCase().includes(text.slice(1).toLowerCase()) && text !== '/' + c.name).slice(0, 8);
  const stop = state.commands.find(c => c.name === 'stop' || c.name === 'interrupt');
  // Catalog frames carry new objects and can arrive in partial batches.
  // Keep the explicit selection visible even while its catalog reloads.
  const models = state.options?.models ?? [];
  const modes = state.options?.modes ?? [];
  const info = state.session?.info;
  const running = info?.currentModel;
  const option = model ?? models.find(m => running && m.providerID === running.providerID && (m.modelID === running.modelID || m.resolvedModelID === running.modelID));
  const speeds = option?.serviceTiers ?? [];
  // Effort and speed belong to a model. Choosing one keeps the running model.
  const refine = (next: { effort?: string; speed?: string }) => choose({ model: option, ...next });
  const context = state.context;
  const used = context?.max ? Math.min(100, Math.round(context.used / context.max * 100)) : undefined;
  const drive = info?.control?.drive;
  const takeover = state.compatible && state.status === 'Online' && !state.session?.authority?.canMutate && drive &&
    (drive.takeoverAvailable ?? drive.supported);
  const why = state.status === 'Ended' ? state.refusal || t('Session ended') : state.refusal || (state.status !== 'Online' ? '' :
    !allowed && state.session?.authority?.prompt === 'answer-only' ? tr('sessionControlAnswersOnly') :
    !allowed && !takeover ? drive?.reason || tr('sessionControlUnavailableDescription') :
    takeover ? tr('sessionControlObservingDescription') : '');
  return <footer>
    {why && !allowed && <div className="observe-bar"><span>{why}</span>
      {info?.terminalSyncHint && <button title={info.terminalSyncHint.command} onClick={() =>
        void navigator.clipboard.writeText(info.terminalSyncHint!.command).catch(e => fail(errorText(e)))}><Copy/>{tr('sessionCopySyncCommand')}</button>}
      {state.session?.joinExisting ? <button className="primary" onClick={() => conversation.open({ mode: 'resume', reason: 'join-existing',
          owner: state.session?.joinExisting?.ownerRevision })}>{t('Join')}</button> :
        state.session?.restoreDrive ? <button className="primary" onClick={() => conversation.open({ mode: 'resume', reason: 'app-restore' })}>{t('Drive')}</button> :
        takeover ? <button className="primary" onClick={() => {
          if (confirm(tr('sessionTakeoverTitle') + '\n\n' + tr('sessionTakeoverBody'))) conversation.open({
            mode: drive.takeoverMode === 'live' ? 'live' : 'resume', reason: 'takeover' });
        }}>{tr('sessionTakeOver')}</button> : null}
    </div>}
    <section className="composer" onDragOver={e => e.preventDefault()}
    onDrop={e => { e.preventDefault(); if (!busy) attach(e.dataTransfer.files); }}>
    {conflict && <div role="alert">{t('Draft changed on another device.')}
      <button onClick={() => { setConflict(false); edit(text); }}>{t('Keep mine')}</button>
      <button onClick={() => { setConflict(false); edit(state.draft!.text, false); }}>{t('Use remote draft')}</button></div>}
    {error && <div role="alert">{error}<button title={t('Dismiss')} onClick={() => fail('')}><X/></button></div>}
    {progress && <small>{progress}<button onClick={() => upload.current?.abort(Error(t('Upload paused. Send to resume.')))}>{t('Pause upload')}</button></small>}
    {!!files.length && <div className="chips">{files.map(({ file, uploadId }, i) => <button key={i} disabled={busy} onClick={() => {
      replace(files.filter((_, n) => n !== i));
      if (uploadId) void client.request('discard', { ...conversation.ref, uploadId }).catch(e => fail(errorText(e)));
    }}><Paperclip/>{file.name}<X/></button>)}</div>}
    {/^\/\S*$/.test(text) && suggestions.length > 0 && <div className="slash">{suggestions.map(command =>
      <button key={command.name} onClick={() => { edit('/' + command.name + ' '); prompt.current?.focus(); }}>/{command.name}
        {command.description && <small className="truncate">{command.description}</small>}</button>)}</div>}
    <textarea id="prompt" ref={prompt} value={text} rows={1} placeholder={allowed ? t('Message the agent…') : tr('sessionComposerDraftHint')} aria-label={t('Message')}
      onPaste={e => { if (!busy && e.clipboardData.files.length) { e.preventDefault(); attach(e.clipboardData.files); } }}
      onChange={e => { measureInput(e.timeStamp); edit(e.target.value); }} onKeyDown={e => {
        if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.nativeEvent.isComposing &&
            (!desktop || e.ctrlKey || e.metaKey)) { e.preventDefault(); void submit(); }
      }}/>
    <div className="bar"><input hidden multiple type="file" ref={picker} onChange={e => { attach(e.target.files); e.target.value = ''; }}/>
      <button title={t('Attach files')} disabled={busy || restoring} onClick={() => picker.current?.click()}><Paperclip/></button>
      {allowed && <button title={t('Schedule message')} onClick={schedule}><CalendarClock/></button>}
      <Dictation native={dictate} disabled={busy || conflict} fail={fail} append={value => {
        edit(current.current + (current.current && !/\s$/.test(current.current) ? ' ' : '') + value);
      }}/>
      {allowed && <>
      <Pick label={t('Agent mode')} name={t('Agent')} disabled={busy} value={info?.currentAgent ?? ''}
        options={state.options?.agents?.map(a => [a.name, a.name]) ?? []}
        change={agent => conversation.act({ kind: 'set-agent', agent }).catch(err => fail(errorText(err)))}/>
      <Pick label={t('Permission mode')} name={info?.currentMode || t('Mode')} value={mode || (info?.currentMode ?? '')} chosen={mode}
        options={modes.map(m => [m.value, m.label])} change={mode => choose({ mode })}/>
      {(models.length > 0 || model) && <Pick label={t('Model')} name={model?.label || running?.label || running?.modelID || info?.model || t('Model')}
        value={String(option ? models.findIndex(m => m.providerID === option.providerID && m.modelID === option.modelID && m.variant === option.variant) : -1)}
        options={models.map((m, i) => [String(i), m.label])} change={i => choose({ model: models[+i], effort: '', speed: '' })}/>}
      <Pick label={t('Effort')} name={t('Effort')} value={effort || (model ? '' : running?.reasoningEffort ?? '')}
        options={option?.reasoningEfforts?.map(e => [e.effort, e.label]) ?? []} change={effort => refine({ effort })}/>
      {speeds.length > 0 && <Pick label={t('Speed')} name={t('Speed')}
        value={speed || (model ? '' : info?.currentServiceTier ?? '')} options={[['default', tr('speedStandard')], ...speeds.map(s => [s.id, s.label] as [string, string])]}
        change={speed => refine({ speed })}/>}</>}
      <span className="spacer"/>
      {context && <small className="context" title={context.max ? tr('sessionContextMeterTooltipExact', { used: context.used.toLocaleString(document.documentElement.lang),
        max: context.max.toLocaleString(document.documentElement.lang), percent: used! }) : undefined}>
        {used !== undefined && <meter aria-hidden min={0} max={100} value={used} data-low={used >= 90 ? 'critical' : used >= 75 ? 'low' : undefined}/>}
        {compactCount(context.used, true)}{context.max && ' / ' + compactCount(context.max, true)}</small>}
      {stop && info?.status === 'working' && allowed && <button title={t('Stop')} data-stop onClick={() =>
        conversation.act({ kind: 'command', name: stop.name }).catch(e => fail(errorText(e)))}><Square/></button>}
      <button className="primary" disabled={!allowed || restoring || busy || conflict || !(files.length || text.trim())}
        onClick={submit} title={t('Send prompt')} aria-label={t('Send prompt')}><ArrowUp/></button>
    </div></section></footer>;
}
