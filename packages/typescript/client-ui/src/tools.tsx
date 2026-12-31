import { useHistorySearch, type SearchSource } from './history-search';
import { formatMessage, t, tr } from './i18n';
import { Welcome } from './previous';
import { Copy, Group } from './fields';
import { Keys } from './keys';
import { useState, useRef, useEffect, type ReactNode } from 'react';
import { Bell, Command, Search, X, CalendarClock, RefreshCw } from 'lucide-react';
import type { AttentionEventView, SessionInfo, ScheduleCreate, ScheduleRecord, ScheduleRetryPolicy, ModelOption } from '@cosyncing/protocol';
import type { Client, Profile, Agent } from '@cosyncing/broker-client';
import { errorText, type Account, type Host, type Row } from '@cosyncing/client-core';
import { StatusMark } from './session-list';
import { Dialog, Resource } from './common';
import { FolderField } from './folder-field';

export function Servers({ host, renew, choose, close }: {
  host: Host; renew?: Account; choose: (account: Account) => void; close?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const [pairing, pair] = useState(false);
  // Unknown until the system answers. The box stays disabled meanwhile, so a
  // click never lands on a value that is about to change.
  const [kept, keep] = useState(host.canRemember ? undefined : true);
  useEffect(() => { void host.canRemember?.().then(keep, () => keep(false)); }, [host]);
  async function add(form: FormData) {
    setBusy(true);
    fail('');
    try {
      const input: Profile = { origin: renew?.origin ?? String(form.get('origin')).trim(), token: String(form.get('token') || '').trim(),
        offer: String(form.get('offer') || '').trim(), peer: form.has('peer') };
      choose(await host.add(input, form.has('remember'), renew?.id));
    } catch (e) { fail(errorText(e)); }
    finally { setBusy(false); }
  }
  const form = <form className="form" onSubmit={e => { e.preventDefault(); void add(new FormData(e.currentTarget)); }}>
    <label>{t('Server address')}<input type="url" required name="origin" readOnly={!!renew}
      defaultValue={renew?.origin ?? (host.desktop ? 'http://127.0.0.1:7734' : location.origin)}/></label>
    {host.desktop && <label className="check"><input type="checkbox" checked={pairing} onChange={e => pair(e.target.checked)}/>{t('Use a one-time pairing link')}</label>}
    {pairing ? <label>{t('Pairing link')}<input name="offer" type="password" autoComplete="off" placeholder="cosyncing://pair…" required/></label> : <>
      <label>{t('Access token')}<input type="password" autoComplete="off" name="token" placeholder={t('If required')}/></label>
      <label className="check"><input type="checkbox" name="peer"/>{t('Paired device credential')}</label></>}
    {host.desktop && <label className="check"><input type="checkbox" name="remember" checked={kept ?? true} disabled={kept === undefined}
      onChange={e => keep(e.target.checked)}/>{t('Remember on this computer')}</label>}
    {error && <p role="alert">{t(error)}</p>}<button disabled={busy} className="primary">{busy ? t('Connecting…') : t('Connect')}</button>
  </form>;
  if (!close) return <Welcome host={host}>{form}</Welcome>;
  return <Dialog title={renew ? t('Sign in again') : tr('serversAddTitle')} close={close}>{form}</Dialog>;
}
export type Action = { label: string; group?: boolean; hint?: string; shortcut?: string; disabled?: string; run: () => void; icon?: ReactNode };
export function Devices({ client, origin, anywhere }: { client: Client; origin: string; anywhere: boolean }) {
  const [error, fail] = useState('');
  const [offer, show] = useState<{ qr: string; expiresAt: string }>();
  const [busy, pending] = useState(false);
  useEffect(() => {
    if (!offer) return;
    const timer = setTimeout(() => show(undefined), Math.max(0, Date.parse(offer.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [offer]);
  return <Group title={t('Paired devices')}>
    <Resource name="peers" query={() => client.request('peers', null)}>{({ peers }, refresh) => <>
      {peers.map(p => <div key={p.peerId} className="setting"><Copy title={p.label || p.peerId}
        hint={p.roles.join(', ') + ' · ' + new Date(p.acceptedAt).toLocaleDateString(document.documentElement.lang)}/><button className="danger" onClick={() => {
          if (!confirm(formatMessage('Revoke access for {device}?', { device: p.label || p.peerId }))) return;
          void client.request('revoke', p.peerId).then(refresh, e => fail(errorText(e)));
        }}>{t('Revoke')}</button></div>)}
      <form className="setting" onSubmit={e => {
        e.preventDefault(); fail(''); pending(true);
        const clientLabel = String(new FormData(e.currentTarget).get('name'));
        void client.request('offer', { clientLabel, brokerUrl: origin }).then(show, e => fail(errorText(e))).finally(() => pending(false));
      }}><input name="name" aria-label={t('Device name')} required placeholder={t('Device name')}/>
        <button className="outline" disabled={busy}>{t('Create pairing link')}</button></form>
      {offer && <div className="setting-form"><p className="hint">{t('Share only with the intended device. Expires')} {new Date(offer.expiresAt).toLocaleTimeString()}.
        {anywhere && ' ' + t('The device can then open any file the server’s account can read, such as keys in its home folder.')}</p>
        <input aria-label={t('One-time pairing link')} value={offer.qr} readOnly type="password"/>
        <button onClick={() => navigator.clipboard.writeText(offer.qr).catch(e => fail(errorText(e)))}>{t('Copy link')}</button>
        <button onClick={() => { show(undefined); refresh(); }}>{t('Done')}</button></div>}
    </>}</Resource>{error && <p role="alert">{error}</p>}</Group>;
}
export function Palette({ actions, close, title, find, changed, pending }: {
  pending?: boolean;
  actions: Action[]; close: () => void; title: string; find?: boolean; changed?: (query: string) => void;
}) {
  const [query, set] = useState('');
  const [index, select] = useState(0);
  const current = useRef<HTMLButtonElement>(null);
  const filtered = actions.filter(a => ((a.icon ? a.label : t(a.label)) + ' ' + (a.hint ?? '') + ' ' + (a.shortcut ?? '')).toLowerCase().includes(query.trim().toLowerCase())).slice(0, 100);
  const active = Math.min(index, filtered.length - 1);
  function run(action?: Action) { if (action && !action.disabled) { close(); action.run(); } }
  // Some engines return a promise from scrollIntoView. React must not
  // receive it as an effect cleanup when the palette is dismissed.
  useEffect(() => { void current.current?.scrollIntoView({ block: 'nearest' }); }, [active]);
  return <Dialog title={title} close={close}>
    <div className="search">{find ? <Search/> : <Command/>}
      <input autoFocus aria-label={title} value={query} placeholder={find ? t('Type to search') : t('Type a command or session name')}
        onChange={e => { set(e.target.value); select(0); changed?.(e.target.value); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || !filtered.length) return;
          if (e.key === 'Enter') { e.preventDefault(); run(filtered[active]); }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            select((active + (e.key === 'ArrowDown' ? 1 : -1) + filtered.length) % filtered.length);
          }
        }}/></div>
    <div className="choices">{filtered.map((a, i) => <button key={i} ref={i === active ? current : undefined}
      disabled={!!a.disabled} className={i === active ? 'selected' : ''} onClick={() => run(a)}>{a.icon}<span>{a.icon ? a.label : t(a.label)}</span>
      <small>{a.disabled ? t(a.disabled) : a.shortcut ? <Keys of={a.shortcut}/> : a.hint}</small></button>)}
      {pending ? <p>{t('Loading…')}</p> : !filtered.length && <p>{t('No matches in the available results.')}</p>}</div>
  </Dialog>;
}
export function SearchHistory({ entries, go, close, more, clear, source, start }: {
  source: SearchSource; start?: number;
  clear?: () => void;
  entries: [string, { title: string; rows: Row[] }][]; go: (session: string, key: string, text: string, position?: number) => void;
  close: () => void; more?: { older?: string; newer?: string; load: (newer: boolean) => void; pending: boolean; error?: 'older' | 'newer' };
}) {
  const [query, set] = useState('');
  const [composing, compose] = useState(false);
  const [selected, select] = useState(0);
  const [auto, setAuto] = useState(true);
  const [excluded, exclude] = useState<string[]>([]);
  const needle = query.trim().toLowerCase();
  const { hits, choices, busy } = useHistorySearch(source, more ? entries[0]?.[0] : undefined,
    composing ? '' : needle, excluded, entries, start);
  const active = Math.min(selected, hits.length - 1);
  function open(i: number) {
    const hit = hits[i];
    if (hit) go(hit.id, hit.key, hit.text, hit.position);
  }
  const lookup = useRef(more);
  lookup.current = more;
  useEffect(() => {
    if (!needle || composing || busy || hits.length || !auto || !more || more.error || !more.older && !more.newer || more.pending) return;
    const timer = setTimeout(() => { setAuto(false); if (!document.hidden) lookup.current?.load(!lookup.current.older); }, 500);
    return () => clearTimeout(timer);
  }, [needle, composing, busy, hits.length, auto, more?.older, more?.newer, more?.pending, more?.error]);
  return <Dialog title={t(more ? 'Find in session' : 'Search conversations')} close={close}>
    <div className="search"><Search/><input autoFocus placeholder={t('Search messages')} aria-label={t('Search messages')} value={query}
      onCompositionStart={() => compose(true)} onCompositionEnd={() => compose(false)}
      onChange={e => { set(e.target.value); select(0); setAuto(true); }} onKeyDown={e => {
        if (e.nativeEvent.isComposing || !hits.length) return;
        if (e.key === 'Enter') open(active);
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          const i = (active + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % hits.length;
          select(i);
          document.querySelectorAll('.choices button')[i]?.scrollIntoView({ block: 'nearest' });
        }
      }}/></div>
    <p>{more ? t('Saved and open messages') :
      formatMessage('Local history from {count} sessions on this server', { count: choices.size })} · {' '}
      {formatMessage('{count} matches', { count: hits.length })}</p>
    {clear && <><details><summary>{t('Choose sessions')}</summary>
      {[...choices].map(([id, { title, count }]) => <label key={id} style={{ display: 'block' }}>
        <input type="checkbox" checked={!excluded.includes(id)} onChange={e => {
          exclude(e.target.checked ? excluded.filter(k => k !== id) : [...excluded, id]); select(0);
        }}/>{title} · {count}</label>)}</details>
      <button onClick={clear}>{t('Clear local search history')}</button></>}
    <div className="choices">{hits.map(({ title, text, at }, i) => <button key={i}
      className={i === active ? 'selected' : ''} onClick={() => open(i)}><span>{text.slice(Math.max(at - 30, 0), at)}
      <mark>{text.slice(at, at + needle.length)}</mark>{text.slice(at + needle.length, at + needle.length + 60)}</span><small>{title}</small></button>)}</div>
    {busy && <p role="status">{t('Searching…')}</p>}
    {more && (more.pending ? <p role="status">{t('Searching…')}</p> : more.error ?
      <p role="alert">{t('Could not load messages.')} <button onClick={() => more.load(more.error === 'newer')}>{t('Retry')}</button></p> : <>
        {more.older && <button onClick={() => more.load(false)}>{t('Search older messages')}</button>}
        {more.newer && <button onClick={() => more.load(true)}>{t('Search newer messages')}</button>}
      </>)}
  </Dialog>;
}
export const when = (time?: number) => {
  if (!time) return null;
  const date = new Date(time);
  const locale = document.documentElement.lang;
  return <time dateTime={date.toISOString()} title={date.toLocaleString(locale)}>{date.toLocaleString(locale,
    date.toDateString() === new Date().toDateString() ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : { day: 'numeric', month: 'short' })}</time>;
};
export type Notice = { account: Account; name: string; event: AttentionEventView };
export function eventStatus(event: AttentionEventView) {
  if (event.kind === 'run-failed' || event.kind === 'scheduled-send-failed') return 'failed';
  if (event.state === 'active' && (event.kind === 'question-required' || event.kind === 'permission-required')) return 'needs-input';
  return event.readAt ? undefined : 'unread';
}
export function Inbox({ notices, act, refresh, clear, scope, loading }: { notices: Notice[]; clear: ReactNode; scope: ReactNode;
  loading: boolean; act(notice: Notice, dismiss: boolean): void; refresh(): void }) {
  const [unread, filter] = useState(false);
  const fresh = notices.filter(n => !n.event.readAt);
  const visible = unread ? fresh : notices;
  return <section><header className="page-title"><h2>{t('Notifications')}</h2>{scope}</header>
    <div className="bar"><div className="segments">{[false, true].map(value =>
      <button key={String(value)} aria-pressed={unread === value} onClick={() => filter(value)}>
        {t(value ? 'Unread' : 'All')}<small>{value ? fresh.length : notices.length}</small>
      </button>)}</div><span className="spacer"/>{clear}<button onClick={refresh} title={t('Refresh')}><RefreshCw/></button></div>
    {!visible.length && <div className="empty"><Bell/>{loading ? t('Loading…') : t('No notifications')}</div>}
    {visible.map(n => <div className={'notice' + (n.event.readAt ? '' : ' fresh')} key={n.account.id + ':' + n.event.id}>
      <button className="queue-row" onClick={() => act(n, false)}>
        <StatusMark status={eventStatus(n.event)}/>
        <strong className="truncate">{n.event.sessionTitle || n.event.title}</strong>
        <small className="truncate">{n.event.sessionTitle ? n.event.title : n.event.summary}</small>
        {n.name && <small className="truncate" title={n.name}>{n.name}</small>}{when(n.event.updatedAt)}</button>
      <button title={t('Dismiss')} onClick={() => act(n, true)}><X/></button>
    </div>)}</section>;
}
function RetryFields({ policy }: { policy?: ScheduleRetryPolicy }) {
  return <details><summary>{t('Retries and quota')}</summary>
    <label>{t('Maximum retries')}<input name="count" type="number" min="0" max="10" defaultValue={policy?.maxRetries ?? 0}/></label>
    <label>{t('Delay in seconds')}<input name="delay" type="number" min="1" max="86400" defaultValue={(policy?.delayMs ?? 60000) / 1000}/></label>
    <label><input name="double" type="checkbox" defaultChecked={policy?.backoff === 'exponential'}/>{t('Double delay after each retry')}</label>
    <label><input name="quota" type="checkbox" defaultChecked={policy?.retryOn.includes('quota')}/>{t('Retry quota failures too')}</label>
  </details>;
}
function retries(data: FormData): ScheduleRetryPolicy | undefined {
  const maxRetries = Number(data.get('count'));
  return maxRetries ? { maxRetries, delayMs: Number(data.get('delay')) * 1000,
    backoff: data.has('double') ? 'exponential' : 'fixed', retryOn: data.has('quota') ? ['delivery', 'quota'] : ['delivery'] } : undefined;
}
export function Launch({ client, session, schedule, directory, projects, created, close }: {
  client: Client; session?: SessionInfo; schedule?: boolean; directory?: string; projects: string[]; created: (s: SessionInfo, mode: 'resume' | 'live', draft: string) => void; close: () => void;
}) {
  const [error, fail] = useState('');
  const [busy, setBusy] = useState(false);
  const [repeat, change] = useState('');
  const [selected, select] = useState<Agent>();
  const [model, choose] = useState<ModelOption>();
  const existing = !!session && schedule;
  async function submit(data: FormData) {
    setBusy(true);
    const field = (name: string) => String(data.get(name) || '').trim();
    const tool = existing ? session.tool : field('tool');
    const options = { title: field('title') || undefined, directory: field('directory') || undefined,
      model: model && { providerID: model.providerID, modelID: model.modelID, variant: model.variant,
        reasoningEffort: field('effort') || undefined, serviceTier: field('tier') || undefined },
      permissionMode: field('mode') || undefined };
    try {
      if (schedule) {
        const at = new Date(field('at')).getTime();
        const text = field('message');
        const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const body: ScheduleCreate = existing ? { kind: 'message', tool, text, sessionId: session.id, sessionTitle: session.title, at } :
          { kind: 'new-session', tool, text, ...options, ...(repeat === 'cron' ?
            { cron: { expression: field('cron'), timeZone } } : { at, timeZone, repeat: repeat === 'daily' || repeat === 'weekdays' ? repeat : undefined }) };
        await client.request('schedule', { ...body, retryPolicy: retries(data) });
        close();
      } else {
        const result = await client.request('create', { tool, options });
        created(result.session, result.attachMode, field('message'));
      }
    } catch (e) { fail(errorText(e)); }
    finally { setBusy(false); }
  }
  return <Dialog title={t(schedule ? 'Schedule a message' : 'New session')} close={close}>
    <form className="form" onSubmit={e => { e.preventDefault(); void submit(new FormData(e.currentTarget)); }}>
      {existing ? <h3>{session.title}</h3> : <>
        <Resource name="agents" query={() => client.request('agents', null)}>{data =>
          <label>{t('Agent')}<select required name="tool" value={selected?.id ?? ''} onChange={e => {
            choose(undefined); select(data.agents.find(a => a.id === e.target.value));
          }}>
            <option value="">{t('Select an agent')}</option>{[...data.agents].sort((a, b) => +!!b.canCreateSession - +!!a.canCreateSession).map(a =>
              <option key={a.id} value={a.id} disabled={!a.canCreateSession}>{a.displayName || a.id}{a.canCreateSession ? '' : ' · ' + t('Unavailable')}</option>)}
          </select></label>}</Resource>
        {selected?.canSelectModelAtCreation && <Resource name={'models:' + selected.id} key={'models' + selected.id} query={() => client.request('models', selected.id)}>
          {({ models }) => <label>{t('Model')}<select name="model" defaultValue="-1" onChange={e => choose(models[+e.target.value])}>
            <option value="-1">{t('Agent default')}</option>
            {models.map((m, i) => <option key={i} value={i}>{m.label}</option>)}</select></label>}</Resource>}
        {model && <div className="bar" key={model.providerID + model.modelID + model.variant}>
          {!!model.reasoningEfforts?.length && <label>{t('Effort')}<select name="effort">
            <option value="">{t('Default')}</option>{model.reasoningEfforts.map(e => <option key={e.effort} value={e.effort}>{e.label}</option>)}
          </select></label>}
          {!!model.serviceTiers?.length && <label>{t('Speed')}<select name="tier">
            <option value="">{t('Default')}</option>{model.serviceTiers.map(tier => <option key={tier.id} value={tier.id}>{tier.label}</option>)}
          </select></label>}
        </div>}
        {!schedule && selected?.canSelectPermissionModeAtCreation && <Resource name={'modes:' + selected.id} key={'modes' + selected.id} query={() => client.request('modes', selected.id)}>
          {({ modes }) => <label>{t('Permission mode')}<select name="mode"><option value="">{t('Agent default')}</option>
            {modes.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}</select></label>}</Resource>}
        <FolderField client={client} projects={projects} initial={directory ?? session?.cwd}/>
        <label>{t('Session name')}<input name="title"/></label>
        {!schedule && <label>{t('First message · review before sending')}<textarea name="message" rows={3}/></label>}
      </>}
      {schedule && <><label>{t('Message')}<textarea name="message" rows={4} required/></label>
        {!existing && <label>{t('Repeat')}<select value={repeat} onChange={e => change(e.target.value)}>
          <option value="">{t('Once')}</option><option value="daily">{t('Daily')}</option><option value="weekdays">{t('Weekdays')}</option><option value="cron">{t('Cron')}</option>
        </select></label>}
        {repeat === 'cron' ? <label>{t('Expression')}<input name="cron" required/></label> :
          <label>{t('Send at')} · {Intl.DateTimeFormat().resolvedOptions().timeZone}<input name="at" type="datetime-local" required/></label>}</>}
      {schedule && <RetryFields/>}
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={busy || (!existing && !selected?.canCreateSession)}>{schedule ? t('Schedule') : t('Create session')}</button>
    </form>
  </Dialog>;
}
export function Schedules({ client, name, account }: { account: Account; client: Client; name: string }) {
  const [error, fail] = useState('');
  const [editing, edit] = useState<ScheduleRecord>();
  const [busy, setBusy] = useState(false);
  async function mutate(action: () => Promise<unknown>, reload: () => void) {
    setBusy(true); fail('');
    try { await action(); edit(undefined); reload(); }
    catch (e) { fail(errorText(e) + ' Refresh to review any changes before retrying.'); }
    finally { setBusy(false); }
  }
  return <section>{name && <h3>{name}</h3>}
    {error && <p role="alert">{error}</p>}
    <Resource name="schedules" server={account} query={() => client.request('schedules', null)}>{({ schedules }, reload) => <>
      <button onClick={reload}><RefreshCw/>{t('Refresh')}</button>
      {!schedules.length && <div className="empty"><CalendarClock/>{t('No scheduled messages.')}</div>}
      {schedules.map(s => <section key={s.id}><h3>{s.title || s.sessionTitle || s.tool}</h3><p>{s.text}</p>
        <small>{new Date(s.at).toLocaleString()} · {s.state} · {s.cron?.expression ?? s.repeat ?? 'Once'} {s.cron?.timeZone ?? s.timeZone}</small>
        {s.lastError && <p role="alert">{s.lastError}</p>}
        {s.nextRetryAt && <p>{t('Retry')} {s.retryAttempt} · {new Date(s.nextRetryAt).toLocaleString()}</p>}
        <div className="bar">
          {['paused', 'scheduled'].includes(s.state) && <button onClick={() => edit(s)}>{t('Edit')}</button>}
          {(['run-now', s.state === 'paused' ? 'resume' : 'pause', 'recover-quota', 'cancel'] as const).map(action =>
            (action === 'recover-quota' && s.lastFailureKind !== 'quota' || action === 'pause' && s.state !== 'scheduled') ? null :
            <button key={action} disabled={busy} onClick={() => {
              if (action !== 'pause' && action !== 'resume' &&
                  !confirm(formatMessage('Confirm {action}?', { action: t(action.replace('-', ' ')) }))) return;
              void mutate(() => client.request('scheduleAction', { action, expectedRevision: s.revision, id: s.id }), reload);
            }}>{action === 'cancel' && !['scheduled', 'paused'].includes(s.state) ? t('Remove') : t(action.replace('-', ' '))}</button>)}
        </div></section>)}
      {editing && <Dialog title={t('Edit scheduled message')} close={() => edit(undefined)}>
        <form className="form" onSubmit={e => {
          e.preventDefault();
          const form = new FormData(e.currentTarget);
          const at = form.get('at') ? new Date(String(form.get('at'))).getTime() : undefined;
          void mutate(() => client.request('editSchedule', { id: editing.id, changes: {
            expectedRevision: editing.revision, text: String(form.get('text')).trim(), at,
            ...(editing.cron && { cron: { ...editing.cron, expression: String(form.get('cron')) } }),
            retryPolicy: retries(form) ?? null,
          } }), reload);
        }}><label>{t('Message')}<textarea rows={5} name="text" defaultValue={editing.text} required/></label>
          {editing.cron ? <label>{t('Expression')}<input name="cron" defaultValue={editing.cron.expression} required/></label> :
            <label>{t('Reschedule from')} {new Date(editing.at).toLocaleString()}<input name="at" type="datetime-local"/></label>}
          <RetryFields policy={editing.retryPolicy}/>
          {error && <p role="alert">{error}</p>}<button disabled={busy} className="primary">{t('Save changes')}</button>
        </form></Dialog>}
    </>}</Resource></section>;
}
