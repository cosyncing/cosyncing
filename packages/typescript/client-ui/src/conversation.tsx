import { t, tr } from './i18n';
import { clock, compactCount } from './counts';
import { ToolAction, ToolGroup, toolRows, type DisplayRow } from './tool-activity';
import { StructuredValue } from './tool-output';
import { useHeldLinks, Workspace, type FileReference } from './links';
import { memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { elementScroll, observeElementOffset, useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, ArrowDownToLine, ArrowUp, CalendarClock, Check, ChevronRight, Copy, CornerDownRight, FileText, LoaderCircle, MessagesSquare, MonitorSmartphone, Paperclip, Quote, Square, Volume2, X } from 'lucide-react';
import { CONTEXT_INJECTION_EVENT, PEER_MESSAGE_EVENT, STEERING_MESSAGE_EVENT, type AgentMessage, type ContextInjectionPayload,
  type ModelOption, type PeerMessagePayload, type SteeringMessagePayload } from '@cosyncing/protocol';
import type { Client, Outgoing } from '@cosyncing/broker-client';
import { Conversation, errorText, newId, sessionKey, type Snapshot, type Row, words } from '@cosyncing/client-core';
import { measureInput, RichText, type Attachment } from './panels';
import { copyMarkdown, markdownSource, selectionText } from './copy-markdown';
import { fail as report } from './toasts';
import { Dictation, readText, stopReading } from './voice';
import { HistoryBar, type Bar } from './history-bar';
import { messageKeys, useHistoryWindow } from './history-window';
import { Busy, Dialog, load, save } from './common';
import { Chosen } from './fields';
import { mac } from './keys';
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
const fileNote = /\s*Attached file\(s\) [—-] read them from these paths:\n((?:- .+ (?:→|->) `[^`\n]+`\n?)+)$/;
function splitFiles(text: string) {
  const note = fileNote.exec(text);
  return { body: note ? text.slice(0, note.index) : text,
    paths: note ? [...note[1]!.matchAll(/^- (.+?)(?: \([^()]*\))? (?:→|->) `([^`\n]+)`$/gm)].map(([, name, path]) => ({ name: name!, path: path! })) : [] };
}
const TextMessage = memo(function TextMessage({ message, files, open, quote }: {
  message: AgentMessage; files?: Attachment[]; open: (file: Attachment) => void; quote: (text: string) => void;
}) {
  const text = words(message);
  const { body, paths } = message.type === 'user-message' ? splitFiles(text) : { body: text, paths: [] };
  const workspace = useContext(Workspace);
  const [copied, mark] = useState(false);
  const getText = (button: HTMLElement, markdown = true) => {
    const article = button.closest('article')!;
    return selectionText(article, markdown) || (markdown ? text : article.innerText);
  };
  return <article ref={markdownSource(text)}
    className={message.type === 'user-message' ? 'mine' + (message.queued ? ' queued' : '') : 'reply'}>
    {files && <div className="sent-files">{files.map(file => <FileCard key={file.artifactKey ?? file.path} file={file} open={open}/>)}</div>}
    {!files && paths.length > 0 && <div className="sent-files">{paths.map(file => <button className="attachment" key={file.path} title={file.path}
      onClick={() => workspace?.open(file.path)}><Paperclip/><span className="truncate">{file.name}</span></button>)}</div>}
    {message.type === 'user-message' ? (body || message.queued) && <div className="bubble"><RichText source={body} typed/>{message.queued && <small>{t('Queued')}</small>}</div> : <RichText source={text}/>}
    {'bodyTruncated' in message && message.bodyTruncated && <small>{t('Message shortened by server')}</small>}
    <div className="row-actions" onMouseDown={e => e.preventDefault()} onPointerLeave={() => mark(false)} onBlur={() => mark(false)}>
      <button title={t('Copy Markdown')} onClick={e => {
        navigator.clipboard.writeText(getText(e.currentTarget)).then(() => mark(true), e => report(errorText(e)));
      }}>{copied ? <Check/> : <Copy/>}</button>
      <button title={t('Quote')} onClick={e => quote(getText(e.currentTarget))}><Quote/></button>
      {'speechSynthesis' in window && <button title={t('Read aloud or stop')} onClick={e => {
        if (speechSynthesis.speaking) stopReading();
        else readText(getText(e.currentTarget, false));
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
    <div className="tool-output" ref={markdownSource(text)}>{source && <small>{source}</small>}<RichText source={text}/>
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
export function resolvedRequests(rows: Row[]) {
  return new Set(rows.flatMap(({ message: m }) => m.type === 'permission-resolved' ||
    m.type === 'question-resolved' ? [m.requestId] : []));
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
  const settled = resolvedRequests(rows);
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
// Keep a message and its distance above the viewport. Its display row can
// change when a call, its result and the rest of the group arrive separately.
type Place = { key: string; top: number; position?: number; block?: number; offset?: number; previewY?: number };
// The space left above a message that is brought to the top.
const above = 16;
export const places = new WeakMap<Conversation, Place>();
export function Transcript({ state, updating, conversation, client, jump, openFile, findFile, quote, mode }: {
  updating: boolean; client: Client; state: Snapshot; conversation: Conversation; jump?: { key: string; text?: string; position?: number }; openFile: (path: string, file?: Attachment, line?: number) => void;
  findFile: (file: FileReference, at: { x: number; y: number }) => void; quote: (text: string) => void; mode: Mode;
}) {
  const container = useRef<HTMLDivElement>(null);
  const follow = useRef(!places.has(conversation));
  const [away, setAway] = useState(!follow.current);
  const direction = useRef<'older' | 'newer' | 'start'>(undefined);
  const [seeking, seek] = useState<'start' | 'message'>();
  const lastTop = useRef(0);
  const nearby = useRef<Place[]>([]);
  const [space, reserve] = useState(0);
  const id = useId();
  const bar = useRef<Bar>(null);
  const seen = useRef<{ replay?: string; low: number; high: number; rows: number; px: number }>(undefined);
  const [destination, aim] = useState<{ position: number; fraction: number }>();
  // Set while a step to an earlier message still reads older history. It
  // holds where to go on.
  const looking = useRef<{ replay?: string; at?: number }>(undefined);
  const [landing, land] = useState<Place>();
  const landed = useRef<Place>(undefined);
  const display = useCallback((rows: Row[]) => displayRows(rows, mode, jump?.key), [mode, jump?.key]);
  const lastJump = useRef<{ key: string }>(undefined);
  const { rows, indices, positions, starts, start, stop: limit, from, to, atStart, atEnd, load, sizes, estimate } =
    useHistoryWindow(conversation, state.disk, state.rows, display);
  const reportOffset = useRef<(top: number, scrolling: boolean) => void>(undefined);
  const list = useVirtualizer<HTMLDivElement, HTMLElement, string>({
    initialRect: { width: window.innerWidth, height: window.innerHeight },
    count: rows.length, getScrollElement: () => container.current, estimateSize: i => estimate(rows[i]!),
    getItemKey: useCallback((i: number) => rows[i]!.key, [rows]),
    // Keep a fast wheel step painted on each side, even in a run of short rows.
    rangeExtractor({ startIndex, endIndex }) {
      let first = startIndex, last = endIndex;
      for (let px = 0; first && px < 2000;) px += estimate(rows[--first]!);
      for (let px = 0; last + 1 < rows.length && px < 2000;) px += estimate(rows[++last]!);
      return Array.from({ length: last - first + 1 }, (_, i) => first + i);
    },
    paddingStart: 36, paddingEnd: 14 + space,
    anchorTo: 'end', scrollEndThreshold: follow.current ? 1 : -1,
    measureElement(node, entry, view) {
      const key = view.options.getItemKey(view.indexFromElement(node));
      const height = entry?.borderBoxSize[0]?.blockSize ?? node.getBoundingClientRect().height;
      sizes.set(key, height);
      return height;
    },
    observeElementOffset(view, report) {
      reportOffset.current = report;
      return observeElementOffset(view, report);
    },
    scrollToFn(top, options, view) {
      elementScroll(top, options, view);
      // A measurement correction is not a request for another page.
      lastTop.current = view.scrollElement?.scrollTop ?? 0;
    },
  });
  // Include re-measurements during backward scrolling and the row just
  // above a message anchored a few pixels below the top of the viewport.
  list.shouldAdjustScrollPositionOnItemSizeChange = (item, _, view) => {
    const place = places.get(conversation);
    const anchor = place && indices.get(place.key);
    return anchor === undefined ? item.end <= (view.scrollOffset ?? 0) : item.index < anchor;
  };
  const total = list.getTotalSize();
  const items = list.getVirtualItems();
  // During touch and WebKit wheel input the virtualizer can move the drawn
  // rows until the browser accepts a correction to scrollTop.
  const shift = items.length ? list.measurementsCache[items[0]!.index]!.start - items[0]!.start : 0;
  const openCard = useRef((file: Attachment) => opener.current(file.name, file)).current;
  const opener = useRef(openFile);
  opener.current = openFile;
  const workspace = useMemo(() => ({ client, target: conversation.ref,
    open: (path: string, line?: number) => opener.current(path, undefined, line),
    find: (file: FileReference, at: { x: number; y: number }) => finder.current(file, at) }), [client, conversation]);
  const finder = useRef(findFile);
  finder.current = findFile;
  useHeldLinks(container, workspace);

  function position(y: number) {
    y += shift;
    const item = list.getVirtualItemForOffset(y);
    if (!item) return from;
    const a = starts[item.index]!, b = starts[item.index + 1]!;
    return a + (b - a) * Math.max(0, Math.min(1, (y - item.start) / (item.size || 1)));
  }
  // What a stored row takes on the page, from all that was read so far. Folded steps take next to nothing.
  function usual(size: number) {
    const replay = state.disk?.replay;
    const known = seen.current && seen.current.replay === replay ? seen.current : { replay, low: from, high: from, rows: 0, px: 0 };
    const fresh = from > known.high || to < known.low ? to - from : Math.max(0, known.low - from) + Math.max(0, to - known.high);
    if (fresh) {
      known.low = Math.min(known.low, from);
      known.high = Math.max(known.high, to);
      known.rows += fresh;
      known.px += size * fresh / (to - from);
    }
    seen.current = known;
    return known.rows ? known.px / known.rows : 0;
  }
  function nearbyPages(el: HTMLElement, motion?: 'older' | 'newer' | 'jump', moved?: number) {
    const height = el.clientHeight;
    if (!height) return;
    const top = el.scrollTop, bottom = top + height;
    const size = list.getTotalSize();
    const row = usual(size - space);
    bar.current?.update({ start, stop: limit, top: position(top), bottom: position(bottom), height, row,
      above: (from - start) * row + Math.max(0, top + shift), below: (limit - to) * row + Math.max(0, el.scrollHeight - space - bottom),
      fits: atStart && atEnd && el.scrollHeight <= height }, motion, moved);
    const margin = Math.max(3000, 3 * height) + 1600;
    const older = !atStart && top <= margin;
    const newer = !atEnd && size - bottom <= margin;
    if (!older && !newer) { void load(); return; }
    const before = older && (!newer || direction.current !== 'newer');
    // Keep an entire folded group, even if only its first pixel is near.
    const first = list.getVirtualItemForOffset(top - margin + shift);
    const last = list.getVirtualItemForOffset(bottom + margin + shift);
    const low = first ? starts[first.index]! : from;
    const high = last ? starts[last.index + 1]! : to;
    void load({ position: before ? from - 1 : to, height, keep: { low, high } });
  }
  function remember(el: HTMLElement, keep = false) {
    lastTop.current = el.scrollTop;
    conversation.reading.clear();
    if (follow.current) { places.delete(conversation); return; }
    const first = list.getVirtualItemForOffset(el.scrollTop + shift);
    if (!first) return;
    const last = list.getVirtualItemForOffset(el.scrollTop + el.clientHeight + shift)!;
    for (let i = Math.max(0, first.index - 1); i <= Math.min(rows.length - 1, last.index + 1); i++) {
      for (const key of messageKeys(rows[i]!)) conversation.reading.add(key);
    }
    if (keep) return;
    const row = rows[first.index]!;
    let key = row.key;
    let top = el.scrollTop + shift - first.start;
    if (row.steps && top > 0) {
      const node = list.elementsCache.get(row.key);
      for (const step of node?.querySelectorAll<HTMLElement>('.tool-group[open] > [data-step]') ?? []) {
        if (step.offsetTop > top) break;
        if (step.offsetTop + step.offsetHeight > top) {
          key = step.dataset.step!;
          top -= step.offsetTop;
          break;
        }
      }
    }
    // A formula can change the height of a paragraph in this very row.
    const reply = list.elementsCache.get(row.key)?.querySelector<HTMLElement>('.reply');
    const block = reply ? [...reply.children].findLastIndex(child => (child as HTMLElement).offsetTop <= top) : undefined;
    const offset = block !== undefined ? (reply?.children[block] as HTMLElement | undefined)?.offsetTop : undefined;
    const previewY = updating ? el.getBoundingClientRect().top : undefined;
    places.set(conversation, { key, top, block, offset, previewY, position: positions.get(key) });
    // The first visible row may be an unkeyed notice or a tool group that
    // changes shape. Anchor to another visible message in that case.
    if (updating) nearby.current = list.getVirtualItems().filter(r => r.index > first.index && r.index <= last.index)
      .map(r => ({ key: rows[r.index]!.key, top: el.scrollTop - r.start, previewY }));
  }
  function stop() {
    direction.current = undefined;
    looking.current = undefined;
    seek(undefined);
  }
  function go(position: number, fraction: number) {
    stop();
    list.cancelScroll();
    lastJump.current = jump;
    follow.current = fraction === 1 && !state.newer && !state.interrupted;
    setAway(!follow.current);
    reserve(0);
    aim({ position, fraction });
  }
  function latest() {
    go(limit, 1);
    places.delete(conversation);
    conversation.reading.clear();
    if (!state.newer && !state.interrupted && !state.paging) return;
    // Hold no message of the old view, or the end could not replace it.
    follow.current = true;
    setAway(false);
    conversation.open();
  }
  // Your own messages divide a conversation into rounds. A step puts the one
  // above or below at the top of the view, wherever it has to be read from.
  async function step(way: 'older' | 'newer', since?: { replay?: string; at?: number }) {
    const el = container.current!;
    const older = way === 'older';
    const own = ({ message: m, steps, action }: DisplayRow) => !steps && !action && m.type === 'user-message' && !m.queued;
    function show(key: string, position?: number) {
      stop();
      list.cancelScroll();
      lastJump.current = jump;
      aim(undefined);
      reserve(0);
      follow.current = false;
      setAway(true);
      const place = { key, top: -above, position };
      places.set(conversation, place);
      land(place);
    }
    list.getTotalSize();
    const top = el.scrollTop + shift + above;
    const at = (i: number) => list.measurementsCache[i]!.start;
    const i = older ? rows.findLastIndex((row, i) => own(row) && at(i) < top - 8) :
      rows.findIndex((row, i) => own(row) && at(i) > top + 24);
    if (i !== -1) {
      // The last round can be too short to reach the top.
      if (!older && atEnd && at(i) - above >= list.getTotalSize() - el.clientHeight) latest();
      else show(rows[i]!.key, positions.get(rows[i]!.key));
      return;
    }
    const search: { replay?: string; at?: number } = looking.current = {};
    const { disk } = state;
    let next = older ? from - 1 : to;
    if (since?.at !== undefined && since.replay === disk?.replay) next = Math.min(next, since.at);
    seek('message');
    while (disk && (older ? next >= start : next < disk.stop)) {
      const part = await conversation.read(next, disk.replay);
      if (looking.current !== search) return;
      if (!part) { stop(); return; }
      const page = display(part.rows);
      const found = older ? page.findLast(own) : page.find(own);
      if (found) { show(found.key, part.start + part.rows.findIndex(row => row.key === found.key)); return; }
      next = older ? part.start - 1 : part.start + part.rows.length;
    }
    if (!older) {
      const found = atEnd ? undefined : display(state.rows).find(own);
      if (found) show(found.key, limit - state.rows.length + state.rows.findIndex(row => row.key === found.key));
      else latest();
      return;
    }
    const now = conversation.snapshot();
    if (!now.older || now.status !== 'Online' || now.pageError) { move('start'); return; }
    search.replay = disk?.replay;
    search.at = next;
    if (!now.paging) conversation.page();
  }
  function loadMore() {
    const el = container.current;
    const way = direction.current;
    if (!el || !way || document.hidden || !el.clientHeight || state.paging || state.status !== 'Online') return;
    const newer = way === 'newer';
    if (newer ? !atEnd : !atStart) return;
    if (state.pageError === (newer ? 'newer' : 'older')) { stop(); return; }
    const distance = newer ? el.scrollHeight - el.clientHeight - el.scrollTop : el.scrollTop;
    if ((way !== 'start' && distance >= el.clientHeight) || !(newer ? state.newer : state.older)) {
      stop();
      return;
    }
    conversation.page(newer);
  }
  function move(way: 'older' | 'newer' | 'start') {
    const el = container.current!;
    const moved = Math.abs(el.scrollTop - lastTop.current);
    direction.current = way;
    looking.current = undefined;
    seek(way === 'start' ? 'start' : undefined);
    list.cancelScroll();
    lastJump.current = jump;
    aim(undefined);
    follow.current = way === 'newer' && atEnd && !state.newer && !state.interrupted && el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
    setAway(!follow.current);
    // Folded pages can be shorter than a screen. Leave room below the
    // reader so the browser can still apply the entire prepend offset.
    if (way === 'older' && !space && state.older && total < el.clientHeight) reserve(el.clientHeight - total);
    if (follow.current || way === 'start' || space && el.scrollTop + 2 * el.clientHeight < total - space) reserve(0);
    if (way === 'start') {
      aim({ position: start, fraction: 0 });
      return;
    }
    remember(el);
    nearbyPages(el, way, moved);
    loadMore();
  }
  useLayoutEffect(() => {
    const el = container.current!;
    const height = el.clientHeight;
    if (!height) return;
    const home = direction.current === 'start';
    const target = home ? { position: start, fraction: 0 } : destination;
    let place = places.get(conversation);
    const find = jump && jump !== lastJump.current ? jump : undefined;
    const wanted = target?.position ?? (find ? find.position ?? limit : follow.current ? limit :
      place && !indices.has(place.key) ? place.position : undefined);
    if (wanted !== undefined && wanted >= start && wanted <= limit &&
        (wanted < from || !atEnd && wanted >= to) && !(find && indices.has(find.key))) {
      void load({ position: Math.min(Math.floor(wanted), limit - 1), height });
      return;
    }
    // Mount a distant destination in this layout pass, before the browser
    // delivers the scroll event for the new, potentially much shorter run.
    function scroll(y: number) {
      if (Math.abs(el.scrollTop - y) > .5) el.scrollTop = y;
      lastTop.current = el.scrollTop;
      if (Math.abs(el.scrollTop + shift - (list.scrollOffset ?? 0)) > 1) reportOffset.current?.(el.scrollTop, false);
    }
    if (target) {
      // The thumb divides the rows outside the view in this proportion.
      // Invert it in pixels, including partial rows at both edges.
      let low = 0, high = Math.max(0, el.scrollHeight - height);
      const f = target.fraction;
      const at = (y: number) => (1 - f) * position(y) + f * position(y + height);
      const before = !atStart && at(0) > target.position;
      if (before || !atEnd && at(high) < target.position) {
        void load({ position: before ? from - 1 : to, height, keep: { low: from, high: to } });
        return;
      }
      while (high - low > .5) {
        const y = (low + high) / 2;
        if (at(y) < target.position) low = y;
        else high = y;
      }
      scroll(f === 0 ? 0 : f === 1 ? el.scrollHeight : high);
      aim(undefined);
    } else if (find) {
      let i = indices.get(find.key) ?? -1;
      if (i < 0 && find.text) i = rows.findIndex(r => words(r.message) === find.text);
      if (i !== -1) {
        lastJump.current = find;
        stop();
        follow.current = false;
        setAway(true);
        list.getTotalSize();
        const item = list.measurementsCache[i]!;
        scroll(item.start - shift + (item.size - height) / 2);
        remember(el);
        // Keep the hit in view while the surrounding messages are measured.
        const key = rows[i]!.key;
        places.set(conversation, { key, top: el.scrollTop + shift - item.start, position: positions.get(key) });
        nearbyPages(el, 'jump');
        requestAnimationFrame(() => {
          if (!container.current?.closest('.pane.focus')) return;
          const decision = list.elementsCache.get(find.key)?.querySelector<HTMLElement>('[data-decision]');
          (decision?.querySelector<HTMLInputElement>('input:enabled') ?? decision)?.focus({ preventScroll: true });
        });
        return;
      }
    }
    if (!target && follow.current && rows.length) scroll(el.scrollHeight);
    if (!target && !follow.current && place) {
      if (!updating && place.previewY !== undefined && !indices.has(place.key)) {
        place = nearby.current.find(item => indices.has(item.key));
        if (place) places.set(conversation, place);
      }
      const index = place && indices.get(place.key);
      if (place && index !== undefined) {
        const row = rows[index]!;
        const step = row.steps && place.key !== row.key ?
          list.elementsCache.get(row.key)?.querySelector<HTMLElement>('[data-step="' + CSS.escape(place.key) + '"]') : undefined;
        if (!updating && place.previewY !== undefined) {
          place.top += el.getBoundingClientRect().top - place.previewY;
          place.previewY = undefined;
        }
        // A formula can change the height of a paragraph in this very row.
        if (place.block !== undefined && place.offset !== undefined) {
          const block = list.elementsCache.get(place.key)?.querySelector('.reply')?.children[place.block] as HTMLElement | undefined;
          if (block) {
            place.top += block.offsetTop - place.offset;
            place.offset = block.offsetTop;
          }
        }
        list.getTotalSize();
        scroll(list.measurementsCache[index]!.start - shift + (step?.offsetTop ?? 0) + place.top);
        place.position = positions.get(place.key);
        remember(el, true);
        nearbyPages(el, landing === landed.current ? undefined : 'jump');
        landed.current = landing;
        return;
      }
    }
    remember(el);
    // A drag already placed the thumb, even if its final read finished late.
    const dragged = target && target.fraction > 0 && target.fraction < 1;
    nearbyPages(el, !dragged && (target || follow.current) ? 'jump' : undefined);
  }, [total, rows, jump, updating, destination, landing, list.scrollRect?.height, state.outbox, start, limit]);
  useEffect(() => {
    if (state.status !== 'Online' || looking.current && state.pageError) stop();
    else if (!looking.current) loadMore();
    // The page that was missing is here.
    else if (looking.current.at !== undefined && !state.paging) void step('older', looking.current);
  }, [state.paging, state.older, state.newer, state.pageError, state.status, total, atStart, atEnd, seeking]);

  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (!container.current?.closest('.pane.focus') || container.current.closest('[inert]') || document.querySelector('.tab-menu')) return;
      if (e.key !== 'Alt') stop();
      const target = e.target as HTMLElement;
      if (target.closest('.files')) return;
      const mod = e.ctrlKey || e.metaKey;
      const prompt = target instanceof HTMLTextAreaElement && target.hasAttribute('data-prompt');
      // On a Mac, Option with an arrow moves through the paragraphs of a text.
      if (e.altKey && !mod && !e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.defaultPrevented &&
          !document.querySelector('dialog[open]') && (prompt ? !mac || !target.value : !target.closest('input, textarea, select, [contenteditable]'))) {
        e.preventDefault();
        void step(e.key === 'ArrowUp' ? 'older' : 'newer');
        return;
      }
      const paging = e.key.startsWith('Page');
      const sidebar = target.closest('nav') && (paging || mod && (e.key === 'Home' || e.key === 'End'));
      if (e.defaultPrevented || e.isComposing || e.altKey || e.shiftKey || document.querySelector('dialog[open]') ||
          (!sidebar && !(prompt && (paging || mod && !target.value)) && target.closest('input, textarea, select, [contenteditable], [data-decision]'))) return;
      const el = container.current!;
      // Opening a session leaves the focus in the sidebar.
      if (!mod && !el.contains(target) && target !== document.body && !paging) return;
      if (e.key === 'Home') move('start');
      else if (e.key === 'End') latest();
      else {
        const up = ['PageUp', 'ArrowUp'].includes(e.key);
        if (mod || !up && !['PageDown', 'ArrowDown'].includes(e.key)) return;
        el.scrollTop += (up ? -1 : 1) * (paging ? el.clientHeight * .9 : 40);
        move(up ? 'older' : 'newer');
      }
      e.preventDefault();
    }
    window.addEventListener('keydown', key);
    function interrupt(e: Event) {
      const pane = container.current?.closest('.pane');
      if (pane?.contains(e.target as Node) || pane?.classList.contains('focus') && !(e.target as Element).closest('.pane')) stop();
    }
    window.addEventListener('pointerdown', interrupt, true);
    window.addEventListener('wheel', interrupt, true);
    document.addEventListener('visibilitychange', stop);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('pointerdown', interrupt, true);
      window.removeEventListener('wheel', interrupt, true);
      document.removeEventListener('visibilitychange', stop);
    };
  });
  const body = ({ message: m, key, action, steps, files }: DisplayRow) =>
    steps ? <ToolGroup steps={steps}/> : action ? <ToolAction key={jump?.key === key ? 'selected' : 'tool'}
      action={action} selected={jump?.key === key}/> :
      m.type === 'model-output' || m.type === 'user-message' ? <TextMessage message={m} files={files} open={openCard} quote={quote}/> :
      m.type === 'question-request' || m.type === 'permission-request' ? <Decision message={m} conversation={conversation}
        enabled={state.compatible && state.session?.authority?.canMutate === true}/> : <Detail m={m} openFile={openFile}/>;
  return <div className="transcript-wrap">
    {(state.paging || state.pageError || seeking) && <div className="earlier bar" role="status">
      {state.pageError ? <>{t('Could not load messages.')}<button onClick={() => {
        direction.current = state.pageError;
        conversation.page(state.pageError === 'newer');
      }}>{t('Retry')}</button></> : seeking ? <><LoaderCircle className="spin"/>{t(seeking === 'start' ? 'Going to the start…' : 'Finding your message…')}</> : t('Loading…')}
    </div>}
    <div className="transcript" id={id} ref={container} tabIndex={0} onCopy={copyMarkdown} aria-label={t('Conversation')} onClickCapture={e => {
      if ((e.target as Element).closest('summary, .tool-output button')) {
        follow.current = false;
        remember(e.currentTarget);
      }
    }} onWheel={e => {
      const block = (e.target as Element).closest('pre');
      if (block && (e.deltaY < 0 ? block.scrollTop > 0 : block.scrollTop + block.clientHeight < block.scrollHeight)) return;
      if (!e.ctrlKey && e.deltaY) move(e.deltaY < 0 ? 'older' : 'newer');
    }} onScrollCapture={e => {
      if (e.target !== e.currentTarget) return;
      const el = e.currentTarget;
      const delta = el.scrollTop - lastTop.current;
      // When a line above the message box goes away, the view grows and the
      // browser moves it back to the end. That is not the reader scrolling up.
      if (follow.current && atEnd && el.scrollHeight - el.scrollTop - el.clientHeight <= 2) { lastTop.current = el.scrollTop; return; }
      if (delta) move(delta < 0 ? 'older' : 'newer');
    }}>
      {!rows.length && (state.status === 'Failed' ? <div className="empty problem"><strong>{tr('sessionDetailBootstrapFailureTitle')}</strong>
          <p>{state.feedback}</p><button className="outline" onClick={() => conversation.open()}>{t('Retry')}</button></div> :
        state.occupied ? null : state.loaded ? <div className="empty">{t('No messages yet')}</div> :
        state.slow ? <div className="empty problem"><strong>{tr('sessionDetailBootstrapTimeoutTitle')}</strong>
          <p>{tr('sessionDetailBootstrapTimeoutBody')}</p><button className="outline" onClick={() => conversation.open()}>{t('Retry')}</button></div> :
        <Busy shape="chat-lines"/>)}
      <Workspace.Provider value={workspace}><div className="paper" style={{ height: rows.length ? total : 0 }}>
        {!!rows.length && (!updating || !!state.disk) && !state.older && !state.gap && atStart && <small className="start">{t('Start of session')}</small>}
        {items.map(item => {
          const row = rows[item.index]!;
          return <div key={row.key} data-index={item.index} ref={list.measureElement}
            className={'row' + (jump?.key === row.key ? ' target' : '')} style={{ transform: `translateY(${item.start}px)` }}>{body(row)}</div>;
        })}
      </div></Workspace.Provider>
      {atEnd && state.outbox && !state.newer && <div className="paper"><article className="mine queued">
        {state.outbox.files.length > 0 && <div className="sent-files">{state.outbox.files.map((name, i) => <span className="attachment" key={i}><Paperclip/><span className="truncate">{name}</span></span>)}</div>}
        <div className="bubble">{state.outbox.text}<small>{t('Sending…')}</small></div></article></div>}
    </div>
    <HistoryBar id={id} bar={bar} go={go}/>
    <div className="rounds">
      <button title={tr('sessionHistoryPreviousPrompt')} data-round="older" onClick={() => void step('older')}><ArrowUp/></button>
      <button title={t('Next user message')} data-round="newer" disabled={!away} onClick={() => void step('newer')}><ArrowDown/></button>
    </div>
    {(away || state.interrupted || state.newer) && <button className="tail" onClick={latest}>
      <ArrowDownToLine/>{t(state.interrupted ? 'Partial history · Return to latest' : 'Latest')}</button>}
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
    <Chosen text={options.find(([id]) => id === value)?.[1] ?? (chosen || name)}/>
    {!listed && <option value="" disabled hidden={!chosen}>{chosen || name}</option>}
    {options.map(([id, text]) => <option key={id} value={id}>{text}</option>)}</select>;
}

// Visiting a workspace page unmounts the editor (and stops dictation).
// Scope unsent choices to that live conversation. Never persist a permission
// override or carry it into another connection, account or session.
const choices = new WeakMap<Conversation, { model?: ModelOption; effort: string; speed: string; mode: string }>();

export function sessionControls(state: Snapshot, conversation: Conversation, fail: (error: string) => void,
  info = state.session?.info) {
  const running = info?.currentModel;
  const currentModel = state.options?.models.find(m => running && m.providerID === running.providerID &&
    (m.modelID === running.modelID || m.resolvedModelID === running.modelID));
  const max = state.context?.max ?? currentModel?.contextWindow;
  const context = state.context && { used: state.context.used, max: max && max > 0 ? max : undefined };
  const allowed = state.compatible && state.status === 'Online' && !!state.session?.authority?.canMutate &&
    state.session.authority.prompt === 'full';
  const command = allowed && info?.status === 'working' && state.commands.find(c => c.name === 'stop' || c.name === 'interrupt');
  const stop = command ? () => conversation.act({ kind: 'command', name: command.name }).catch(e => fail(errorText(e))) : undefined;
  const used = context?.max ? Math.min(100, Math.round(context.used / context.max * 100)) : undefined;
  const drive = info?.control?.drive;
  const takeover = state.compatible && state.status === 'Online' && !state.session?.authority?.canMutate && drive &&
    (drive.takeoverAvailable ?? drive.supported);
  const why = state.status === 'Ended' ? state.refusal || t('Session ended') : state.refusal || (state.status !== 'Online' ? '' :
    !allowed && state.session?.authority?.prompt === 'answer-only' ? tr('sessionControlAnswersOnly') :
    !allowed && !takeover ? drive?.reason || tr('sessionControlUnavailableDescription') :
    takeover ? tr('sessionControlObservingDescription') : '');
  const driveButton = !why || allowed ? null : state.session?.joinExisting ?
    <button className="primary" onClick={() => conversation.open({ mode: 'resume', reason: 'join-existing',
      owner: state.session?.joinExisting?.ownerRevision })}>{t('Join')}</button> :
    state.session?.restoreDrive ? <button className="primary" onClick={() => conversation.open({
      mode: 'resume', reason: 'app-restore' })}>{t('Drive')}</button> :
    takeover ? <button className="primary" onClick={() => {
      if (confirm(tr('sessionTakeoverTitle') + '\n\n' + tr('sessionTakeoverBody'))) conversation.open({
        mode: drive.takeoverMode === 'live' ? 'live' : 'resume', reason: 'takeover' });
    }}>{tr('sessionTakeOver')}</button> : null;
  return { allowed, why, driveButton, stop, context, used, currentModel };
}

// A message whose answer never came, and the row it was sent after.
type Sent = { text: string; last?: string };
// Your own last message, as rows of a running turn can still change.
const before = (rows: Row[]) => (rows.findLast(row => row.message.type === 'user-message') ?? rows.at(-1))?.key;
function arrived(rows: Row[], { text, last }: Sent) {
  const start = last === undefined ? 0 : rows.findIndex(row => row.key === last) + 1;
  // Without that row the same words could be from long ago.
  if (last !== undefined && !start) return false;
  return rows.slice(start).some(({ message: m }) => {
    const echo = m.type === 'user-message' ? m.text :
      m.type === 'event' && m.name === STEERING_MESSAGE_EVENT ? (m.payload as SteeringMessagePayload | undefined)?.text : undefined;
    return !!echo?.trimStart().startsWith(text.trim());
  });
}

export function Composer({ account, conversation, client, state, quoted, dictate, desktop, schedule }: {
  desktop: boolean;
  dictate: import('@cosyncing/client-core').Host['dictate'];
  account: string; conversation: Conversation; state: Snapshot; client: Client; quoted?: { text: string }; schedule(): void;
}) {
  const key = account + ':draft:' + sessionKey(conversation.ref);
  const [text, setText] = useState(() => load(key, ''));
  const recovery = account + ':recovered:' + sessionKey(conversation.ref);
  const [copies, keep] = useState(() => load<string[]>(recovery, []));
  const [choosing, chooseDraft] = useState(() => copies.length > 0 && !load(recovery + ':seen', false));
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [restoring, restore] = useState(true);
  const [saving, retain] = useState<PendingFile[]>();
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
  const [conflict, setConflict] = useState<{ text: string }>();
  const prompt = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pending = useRef(new Set<string>());
  const editing = useRef(!!text);
  const { allowed, why, driveButton, stop, context, used, currentModel } = sessionControls(state, conversation, fail);
  const rev = useRef(0);
  // What this device last agreed on with the server, and what it sent since.
  // While the server has one of these, newer text here is simply ahead and
  // nobody else has written.
  const sharedKey = account + ':shared-draft:' + sessionKey(conversation.ref);
  const shared = useRef(load<string[]>(sharedKey, []));
  function share(...texts: string[]) {
    shared.current = texts;
    save(sharedKey, texts);
  }
  // Leaving the tab or losing the connection ends the wait for an answer.
  // The conversation then shows whether the message arrived.
  const sentKey = account + ':sent:' + sessionKey(conversation.ref);
  const sent = useRef(load<Sent | undefined>(sentKey, undefined));
  function track(value?: Sent) {
    sent.current = value;
    save(sentKey, value);
  }
  const lastQuote = useRef(quoted);
  const current = useRef(text);
  useEffect(() => {
    if (!allowed) {
      clearTimeout(timer.current);
      upload.current?.abort(Error(t('Upload paused. Send to resume.')));
    }
  }, [allowed]);
  function edit(value: string, local = true) {
    if (local && sent.current) track();
    setText(value);
    // Another window can hold newer text that it has not shared yet.
    if (local || load(key, '') === current.current) save(key, value);
    current.current = value;
    editing.current = local;
    clearTimeout(timer.current);
    // Until the choice is made, the other text is the only copy of it.
    if (!allowed || !local || conflict) return;
    push();
  }
  function push() {
    clearTimeout(timer.current);
    const attachment = conversation.attachment;
    timer.current = setTimeout(() => {
      if (attachment !== conversation.attachment || !conversation.snapshot().session?.authority?.canMutate) return;
      // On its way, or already there. As a draft it would come back.
      if (sent.current?.text === current.current) return;
      const updateId = newId();
      if (pending.current.size >= 32) pending.current.delete(pending.current.values().next().value!);
      pending.current.add(updateId);
      const value = current.current;
      try {
        conversation.send({ kind: 'draft', text: value, baseRevision: rev.current, updateId });
        share(...shared.current.slice(-3), value);
      } catch (e) { fail(errorText(e)); }
    }, 350);
  }
  useEffect(() => {
    let active = true;
    void restoreFiles(key).then(files => { if (active) setFiles(files); }, e => fail(errorText(e)))
      .finally(() => { if (active) restore(false); });
    return () => { active = false; clearTimeout(timer.current); upload.current?.abort(); };
  }, []);
  // In the same frame as the reader closing, so nothing typed or read in
  // between misses the quote.
  useLayoutEffect(() => {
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
      share(draft.text);
      if (draft.text === current.current) editing.current = false;
      return;
    }
    if (draft.text === current.current) { editing.current = false; share(draft.text); setConflict(undefined); return; }
    // An empty shared draft has nothing to lose. It is what remains after a
    // send, and the text here may never have reached the server.
    if (!draft.text) {
      if (!editing.current) take('');
      else if (conflict) keepMine();
      return;
    }
    if (!editing.current) take(draft.text);
    else if (shared.current.includes(draft.text)) push();
    else { clearTimeout(timer.current); setConflict({ text: draft.text }); }
  }, [state.draft]);
  useEffect(() => {
    if (busy || restoring || sent.current?.text !== current.current || !arrived(state.rows, sent.current)) return;
    track();
    fail('');
    take('');
    if (files.length) replace([]);
  }, [state.rows, busy, restoring]);
  function take(value: string) {
    setConflict(undefined);
    share(value);
    edit(value, false);
  }
  function keepMine() {
    setConflict(undefined);
    push();
  }
  const [progress, update] = useState('');
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => fail(''), 8000);
    return () => clearTimeout(timer);
  }, [error]);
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
      if (!command && text.trim()) track({ text, last: before(state.rows) });
      const overrides = { permissionMode: mode || undefined,
        model: model && { providerID: model.providerID, modelID: model.modelID, variant: model.variant,
          reasoningEffort: effort || undefined, serviceTier: speed || undefined } };
      const reply = await conversation.act(command && !files.length ? { kind: 'command', name: command.name,
        args: args.length ? text.trim().slice(command.name.length + 1).trimStart() : undefined, ...overrides } :
        { kind: 'prompt', text, files: staged.length ? staged : undefined,
          ...overrides, draftRevision: rev.current });
      track();
      if (current.current === text) {
        take('');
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
    finally {
      update('');
      setBusy(false);
      if (prompt.current?.closest('.pane.focus')) prompt.current.focus();
    }
  }
  function replace(next: PendingFile[]) {
    setFiles(next);
    // A large file takes a while to store. Until then, closing the app loses it.
    retain(next);
    void retainFiles(key, next).catch(e => fail(errorText(e))).finally(() => retain(value => value === next ? undefined : value));
  }
  function attach(list: FileList | null) {
    if (restoring || busy) return;
    try { replace(attachFiles(files, list)); } catch (e) { fail(errorText(e)); }
  }
  const suggestions = !text.startsWith('/') ? [] : state.commands.filter(c =>
    c.name.toLowerCase().includes(text.slice(1).toLowerCase()) && text !== '/' + c.name).slice(0, 8);
  // Catalog frames carry new objects and can arrive in partial batches.
  // Keep the explicit selection visible even while its catalog reloads.
  const models = state.options?.models ?? [];
  const modes = state.options?.modes ?? [];
  const info = state.session?.info;
  const running = info?.currentModel;
  const option = model ?? currentModel;
  const speeds = option?.serviceTiers ?? [];
  // Effort and speed belong to a model. Choosing one keeps the running model.
  const refine = (next: { effort?: string; speed?: string }) => choose({ model: option, ...next });
  return <footer>
    {why && !allowed && <div className="observe-bar"><span title={why}>{why}</span>
      {info?.terminalSyncHint && <button title={info.terminalSyncHint.command} onClick={() =>
        void navigator.clipboard.writeText(info.terminalSyncHint!.command).catch(e => fail(errorText(e)))}><Copy/>{tr('sessionCopySyncCommand')}</button>}
      {driveButton}
    </div>}
    <section className="composer" aria-busy={busy} onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
    onDrop={e => { if (!e.dataTransfer.files.length) return; e.preventDefault(); if (!busy) attach(e.dataTransfer.files); }}>
    {copies.length > 0 && <div className="chips"><button onClick={() => chooseDraft(true)}>{tr('routesRecoveredTitle')}</button>
      <button title={t('Dismiss')} aria-label={t('Dismiss')} onClick={() => { save(recovery, []); keep([]); }}><X/></button></div>}
    {choosing && <Dialog title={tr('routesRecoveredTitle')} close={() => chooseDraft(false)}>
      <p>{t('Which draft should open? Both will stay on this device.')}</p>
      {[...new Set([text, ...copies])].filter(Boolean).map((draft, index) =>
        <button className="draft-choice" key={index} onClick={() => {
          const versions = [...new Set([...copies, text])].filter(Boolean);
          save(recovery, versions);
          keep(versions);
          if (draft !== text) edit(draft, false);
          editing.current = true;
          setConflict(undefined);
          save(recovery + ':seen', true);
          chooseDraft(false);
        }}>{draft}</button>)}
    </Dialog>}
    {conflict && <div className="draft-conflict" role="alert"><MonitorSmartphone/>
      <span><strong>{t('Changed on another device')}</strong><small className="truncate" title={conflict.text}>{conflict.text}</small></span>
      <button className="outline" onClick={keepMine}>{t('Keep mine')}</button>
      <button className="outline" onClick={() => take(conflict.text)}>{t('Use the other')}</button></div>}
    {error && <div role="alert">{error}<button title={t('Dismiss')} onClick={() => fail('')}><X/></button></div>}
    {progress && <small>{progress}<button onClick={() => upload.current?.abort(Error(t('Upload paused. Send to resume.')))}>{t('Pause upload')}</button></small>}
    {!!files.length && <div className="chips" aria-busy={!!saving} title={saving && t('Saving')}>{files.map(({ file, uploadId }, i) => <button key={i} disabled={busy} onClick={() => {
      replace(files.filter((_, n) => n !== i));
      if (uploadId) void client.request('discard', { ...conversation.ref, uploadId }).catch(e => fail(errorText(e)));
    }}><Paperclip/>{file.name}<X/></button>)}</div>}
    {/^\/\S*$/.test(text) && suggestions.length > 0 && <div className="slash">{suggestions.map(command =>
      <button key={command.name} onClick={() => { edit('/' + command.name + ' '); prompt.current?.focus(); }}>/{command.name}
        {command.description && <small className="truncate">{command.description}</small>}</button>)}</div>}
    <textarea data-prompt ref={prompt} value={text} rows={1} placeholder={allowed ? t('Message the agent…') : tr('sessionComposerDraftHint')} aria-label={t('Message')}
      onPaste={e => { if (!busy && e.clipboardData.files.length) { e.preventDefault(); attach(e.clipboardData.files); } }}
      onChange={e => { measureInput(e.timeStamp); edit(e.target.value); }} onKeyDown={e => {
        if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.nativeEvent.isComposing &&
            (!desktop || e.ctrlKey || e.metaKey)) { e.preventDefault(); void submit(); }
      }}/>
    <div className="bar"><input hidden multiple type="file" ref={picker} onChange={e => { attach(e.target.files); e.target.value = ''; }}/>
      <button title={t('Attach files')} disabled={busy || restoring} onClick={() => picker.current?.click()}><Paperclip/></button>
      {allowed && <button title={t('Schedule message')} onClick={schedule}><CalendarClock/></button>}
      <Dictation native={dictate} disabled={busy || !!conflict} fail={fail} append={value => {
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
        {used !== undefined && <meter aria-hidden min={0} max={100} value={used} data-low={used >= 80 ? 'low' : undefined}/>}
        {compactCount(context.used, true)}{context.max && ' / ' + compactCount(context.max, true)}</small>}
      {stop && <button title={t('Stop')} data-stop onClick={stop}><Square/></button>}
      <button className="primary" disabled={!allowed || restoring || busy || !!conflict || !(files.length || text.trim())}
        onClick={submit} title={t('Send prompt')} aria-label={t('Send prompt')}><ArrowUp/></button>
    </div></section></footer>;
}
