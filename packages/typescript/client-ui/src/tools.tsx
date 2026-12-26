import { t } from './i18n';
import { useState, useRef, useEffect, type ReactNode } from 'react';
import { ArrowUpRight, Command, Search, X, CalendarClock, RefreshCw } from 'lucide-react';
import type { AttentionEventView, SessionInfo, ScheduleCreate, ScheduleRecord, ScheduleRetryPolicy, ModelOption } from '@cosyncing/protocol';
import type { Client, Profile, Agent } from '@cosyncing/broker-client';
import { errorText, type Account, type Host, type Row, words } from '@cosyncing/client-core';
import { Dialog, Resource } from './common';

export function Servers({ host, accounts, active, choose, forget, close }: {
  host: Host; accounts: Account[]; active?: string; choose: (account: Account) => void; forget: (id: string) => void; close: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const [pairing, pair] = useState(false);
  async function add(form: FormData) {
    setBusy(true);
    fail('');
    try {
      const input: Profile = { origin: String(form.get('origin')).trim(), token: String(form.get('token') || '').trim(),
        offer: String(form.get('offer') || '').trim(), peer: form.has('peer') };
      choose(await host.add(input, form.has('remember')));
    } catch (e) { fail(errorText(e)); }
    finally { setBusy(false); }
  }
  return <Dialog title={t('Servers')} close={close}>
    {accounts.map(account => <div className="bar" key={account.id}>
      <button onClick={() => choose(account)}>{account.id === active ? '● ' : ''}{account.origin}</button>
      <button title="Forget server" onClick={() => { if (confirm('Remove this server and its local drafts?')) forget(account.id); }}><X/></button>
    </div>)}
    <form className="form" onSubmit={e => { e.preventDefault(); void add(new FormData(e.currentTarget)); }}>
      <label>{t('Server address')}<input type="url" required name="origin" defaultValue={host.desktop ? 'http://127.0.0.1:7734' : location.origin}/></label>
      {host.desktop && <label><input type="checkbox" checked={pairing} onChange={e => pair(e.target.checked)}/>Use a one-time pairing link</label>}
      {pairing ? <label>Pairing link<input name="offer" type="password" autoComplete="off" placeholder="cosyncing://pair…" required/></label> : <>
        <label>{t('Access token')}<input type="password" autoComplete="off" name="token" placeholder="If required"/></label>
        <label><input type="checkbox" name="peer"/>Paired device credential</label></>}
      {host.desktop && <label><input type="checkbox" name="remember"/>Remember on this computer</label>}
      {error && <p role="alert">{error}</p>}<button disabled={busy} className="primary">{busy ? 'Connecting…' : 'Connect'}</button>
    </form>
  </Dialog>;
}
export type Action = { label: string; hint?: string; disabled?: string; run: () => void; icon?: ReactNode };
export function Devices({ client, origin }: { client: Client; origin: string }) {
  const [error, fail] = useState('');
  const [offer, show] = useState<{ qr: string; expiresAt: string }>();
  const [busy, pending] = useState(false);
  useEffect(() => {
    if (!offer) return;
    const timer = setTimeout(() => show(undefined), Math.max(0, Date.parse(offer.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [offer]);
  return <section><h3>Paired devices</h3>
    <Resource query={() => client.request('peers', null)}>{({ peers }, refresh) => <>
      {peers.map(p => <div key={p.peerId} className="bar"><span className="truncate">{p.label || p.peerId}</span>
        <small>{p.roles.join(', ')}</small><button onClick={() => {
          if (!confirm('Revoke access for ' + (p.label || p.peerId) + '?')) return;
          void client.request('revoke', p.peerId).then(refresh, e => fail(errorText(e)));
        }}>Revoke</button></div>)}
      <form className="bar" onSubmit={e => {
        e.preventDefault(); fail(''); pending(true);
        const clientLabel = String(new FormData(e.currentTarget).get('name'));
        void client.request('offer', { clientLabel, brokerUrl: origin }).then(show, e => fail(errorText(e))).finally(() => pending(false));
      }}><input name="name" aria-label="Device name" required placeholder="Device name"/>
        <button disabled={busy}>Create pairing link</button></form>
      {offer && <><p>Share only with the intended device. Expires {new Date(offer.expiresAt).toLocaleTimeString()}.</p>
        <input aria-label="One-time pairing link" value={offer.qr} readOnly type="password"/>
        <button onClick={() => navigator.clipboard.writeText(offer.qr).catch(e => fail(errorText(e)))}>Copy link</button>
        <button onClick={() => { show(undefined); refresh(); }}>Done</button></>}
    </>}</Resource>{error && <p role="alert">{error}</p>}</section>;
}
export function Palette({ actions, close, title, find, changed }: {
  actions: Action[]; close: () => void; title: string; find?: boolean; changed?: (query: string) => void;
}) {
  const [query, set] = useState('');
  const [index, select] = useState(0);
  const current = useRef<HTMLButtonElement>(null);
  const filtered = actions.filter(a => (t(a.label) + ' ' + (a.hint ?? '')).toLowerCase().includes(query.trim().toLowerCase())).slice(0, 100);
  const active = Math.min(index, filtered.length - 1);
  function run(action?: Action) { if (action && !action.disabled) { close(); action.run(); } }
  useEffect(() => current.current?.scrollIntoView({ block: 'nearest' }), [active]);
  return <Dialog title={title} close={close}>
    <div className="search">{find ? <Search/> : <Command/>}
      <input autoFocus aria-label={title} value={query} placeholder={find ? 'Type to search' : 'Type a command or session name'}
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
      <small>{a.disabled ?? a.hint}</small></button>)}
      {!filtered.length && <p>No matches in the available results.</p>}</div>
  </Dialog>;
}
export function SearchHistory({ entries, go, close, more, clear }: {
  clear?: () => void;
  entries: [string, { title: string; rows: Row[] }][]; go: (session: string, key: string, text: string) => void;
  close: () => void; more?: { cursor?: string; load: () => void; pending: boolean };
}) {
  const [query, set] = useState('');
  const [composing, compose] = useState(false);
  const [selected, select] = useState(0);
  const [auto, setAuto] = useState(true);
  const [excluded, exclude] = useState<string[]>([]);
  const needle = query.trim().toLowerCase();
  const hits = entries.filter(([id]) => !excluded.includes(id)).flatMap(([id, entry]) => entry.rows.slice().reverse().flatMap(({ key, message }) => {
    if (!needle || (message.type !== 'model-output' && message.type !== 'user-message')) return [];
    const text = words(message);
    const at = text.toLowerCase().indexOf(needle);
    return at < 0 ? [] : [{ key, id, title: entry.title, text, at }];
  })).slice(0, 100);
  const active = Math.min(selected, hits.length - 1);
  function open(i: number) {
    const hit = hits[i];
    if (hit) { close(); go(hit.id, hit.key, hit.text); }
  }
  const lookup = useRef(more);
  lookup.current = more;
  useEffect(() => {
    if (!needle || composing || hits.length || !auto || !more?.cursor || more.pending) return;
    const timer = setTimeout(() => { setAuto(false); lookup.current?.load(); }, 500);
    return () => clearTimeout(timer);
  }, [needle, composing, hits.length, auto, more?.cursor, more?.pending]);
  return <Dialog title={more ? 'Find in session' : 'Search conversations'} close={close}>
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
    <p>{more ? 'Loaded prompts and replies' : 'Local history from ' + entries.length + ' recently opened sessions on this server'} · {hits.length} matches</p>
    {clear && <><details><summary>Choose sessions</summary>
      {entries.map(([id, { title, rows }]) => <label key={id} style={{ display: 'block' }}>
        <input type="checkbox" checked={!excluded.includes(id)} onChange={e => {
          exclude(e.target.checked ? excluded.filter(k => k !== id) : [...excluded, id]); select(0);
        }}/>{title} · {rows.length} messages</label>)}</details>
      <button onClick={clear}>Clear local search history</button></>}
    <div className="choices">{hits.map(({ title, text, at }, i) => <button key={i}
      className={i === active ? 'selected' : ''} onClick={() => open(i)}><span>{text.slice(Math.max(at - 30, 0), at)}
      <mark>{text.slice(at, at + needle.length)}</mark>{text.slice(at + needle.length, at + needle.length + 60)}</span><small>{title}</small></button>)}</div>
    {more?.cursor && <button disabled={more.pending} onClick={more.load}>{more.pending ? 'Searching…' : 'Search older messages'}</button>}
  </Dialog>;
}
export function Inbox({ events, open, act, refresh }: { events: AttentionEventView[];
  open: (event: AttentionEventView) => void; act: (event: AttentionEventView, dismiss: boolean) => void; refresh: () => void }) {
  return <section><header><h2>{t('Notifications')}</h2><button onClick={refresh} title={t('Refresh')}><RefreshCw/></button></header>
    {!events.length && <p>No notifications</p>}{events.map(event => <div className="notice" key={event.id}>
      <button onClick={() => { open(event); act(event, false); }}><span>{event.title}<small>{event.sessionTitle || event.summary}</small></span><ArrowUpRight/></button>
      <button title={t('Dismiss')} onClick={() => act(event, true)}><X/></button>
    </div>)}</section>;
}
function RetryFields({ policy }: { policy?: ScheduleRetryPolicy }) {
  return <details><summary>Retries and quota</summary>
    <label>Maximum retries<input name="count" type="number" min="0" max="10" defaultValue={policy?.maxRetries ?? 0}/></label>
    <label>Delay in seconds<input name="delay" type="number" min="1" max="86400" defaultValue={(policy?.delayMs ?? 60000) / 1000}/></label>
    <label><input name="double" type="checkbox" defaultChecked={policy?.backoff === 'exponential'}/>Double delay after each retry</label>
    <label><input name="quota" type="checkbox" defaultChecked={policy?.retryOn.includes('quota')}/>Retry quota failures too</label>
  </details>;
}
function retries(data: FormData): ScheduleRetryPolicy | undefined {
  const maxRetries = Number(data.get('count'));
  return maxRetries ? { maxRetries, delayMs: Number(data.get('delay')) * 1000,
    backoff: data.has('double') ? 'exponential' : 'fixed', retryOn: data.has('quota') ? ['delivery', 'quota'] : ['delivery'] } : undefined;
}
export function Launch({ client, session, schedule, created, close }: {
  client: Client; session?: SessionInfo; schedule?: boolean; created: (s: SessionInfo, mode: 'resume' | 'live', draft: string) => void; close: () => void;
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
  return <Dialog title={schedule ? 'Schedule a message' : 'New session'} close={close}>
    <form className="form" onSubmit={e => { e.preventDefault(); void submit(new FormData(e.currentTarget)); }}>
      {existing ? <h3>{session.title}</h3> : <>
        <Resource query={() => client.request('agents', null)}>{data =>
          <label>{t('Agent')}<select required name="tool" value={selected?.id ?? ''} onChange={e => {
            choose(undefined); select(data.agents.find(a => a.id === e.target.value));
          }}>
            <option value="">Select an agent</option>{data.agents.map(a =>
              <option key={a.id} value={a.id} disabled={!a.canCreateSession}>{a.displayName || a.id}{a.canCreateSession ? '' : ' · Unavailable'}</option>)}
          </select></label>}</Resource>
        {selected?.canSelectModelAtCreation && <Resource key={'models' + selected.id} query={() => client.request('models', selected.id)}>
          {({ models }) => <label>{t('Model')}<select name="model" defaultValue="-1" onChange={e => choose(models[+e.target.value])}>
            <option value="-1">Agent default</option>
            {models.map((m, i) => <option key={i} value={i}>{m.label}</option>)}</select></label>}</Resource>}
        {model && <div className="bar" key={model.providerID + model.modelID + model.variant}>
          {!!model.reasoningEfforts?.length && <label>Effort<select name="effort">
            <option value="">Default</option>{model.reasoningEfforts.map(e => <option key={e.effort} value={e.effort}>{e.label}</option>)}
          </select></label>}
          {!!model.serviceTiers?.length && <label>{t('Speed')}<select name="tier">
            <option value="">Default</option>{model.serviceTiers.map(tier => <option key={tier.id} value={tier.id}>{tier.label}</option>)}
          </select></label>}
        </div>}
        {!schedule && selected?.canSelectPermissionModeAtCreation && <Resource key={'modes' + selected.id} query={() => client.request('modes', selected.id)}>
          {({ modes }) => <label>{t('Permission mode')}<select name="mode"><option value="">Agent default</option>
            {modes.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}</select></label>}</Resource>}
        <label>Project directory<input name="directory" defaultValue={session?.cwd}/></label>
        <label>Session name<input name="title"/></label>
        {!schedule && <label>First message · review before sending<textarea name="message" rows={3}/></label>}
      </>}
      {schedule && <><label>{t('Message')}<textarea name="message" rows={4} required/></label>
        {!existing && <label>Repeat<select value={repeat} onChange={e => change(e.target.value)}>
          <option value="">Once</option><option value="daily">Daily</option><option value="weekdays">Weekdays</option><option value="cron">Cron</option>
        </select></label>}
        {repeat === 'cron' ? <label>Expression<input name="cron" required/></label> :
          <label>Send at · {Intl.DateTimeFormat().resolvedOptions().timeZone}<input name="at" type="datetime-local" required/></label>}</>}
      {schedule && <RetryFields/>}
      {error && <p role="alert">{error}</p>}
      <button className="primary" disabled={busy || (!existing && !selected?.canCreateSession)}>{schedule ? 'Schedule' : 'Create session'}</button>
    </form>
  </Dialog>;
}
export function Schedules({ client, add }: { client: Client; add: () => void }) {
  const [error, fail] = useState('');
  const [editing, edit] = useState<ScheduleRecord>();
  const [busy, setBusy] = useState(false);
  async function mutate(action: () => Promise<unknown>, reload: () => void) {
    setBusy(true); fail('');
    try { await action(); edit(undefined); reload(); }
    catch (e) { fail(errorText(e) + ' Refresh to review any changes before retrying.'); }
    finally { setBusy(false); }
  }
  return <><button onClick={add}><CalendarClock/>Schedule new session</button>
    {error && <p role="alert">{error}</p>}
    <Resource query={() => client.request('schedules', null)}>{({ schedules }, reload) => <>
      <button onClick={reload}><RefreshCw/>{t('Refresh')}</button>
      {!schedules.length && <p>No scheduled messages.</p>}
      {schedules.map(s => <section key={s.id}><h3>{s.title || s.sessionTitle || s.tool}</h3><p>{s.text}</p>
        <small>{new Date(s.at).toLocaleString()} · {s.state} · {s.cron?.expression ?? s.repeat ?? 'Once'} {s.cron?.timeZone ?? s.timeZone}</small>
        {s.lastError && <p role="alert">{s.lastError}</p>}
        {s.nextRetryAt && <p>Retry {s.retryAttempt} · {new Date(s.nextRetryAt).toLocaleString()}</p>}
        <div className="bar">
          {['paused', 'scheduled'].includes(s.state) && <button onClick={() => edit(s)}>{t('Edit')}</button>}
          {(['run-now', s.state === 'paused' ? 'resume' : 'pause', 'recover-quota', 'cancel'] as const).map(action =>
            (action === 'recover-quota' && s.lastFailureKind !== 'quota' || action === 'pause' && s.state !== 'scheduled') ? null :
            <button key={action} disabled={busy} onClick={() => {
              if (action !== 'pause' && action !== 'resume' && !confirm('Confirm ' + action + '?')) return;
              void mutate(() => client.request('scheduleAction', { action, expectedRevision: s.revision, id: s.id }), reload);
            }}>{action === 'cancel' && !['scheduled', 'paused'].includes(s.state) ? 'Remove' : action.replace('-', ' ')}</button>)}
        </div></section>)}
      {editing && <Dialog title="Edit scheduled message" close={() => edit(undefined)}>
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
          {editing.cron ? <label>Expression<input name="cron" defaultValue={editing.cron.expression} required/></label> :
            <label>Reschedule from {new Date(editing.at).toLocaleString()}<input name="at" type="datetime-local"/></label>}
          <RetryFields policy={editing.retryPolicy}/>
          {error && <p role="alert">{error}</p>}<button disabled={busy} className="primary">Save changes</button>
        </form></Dialog>}
    </>}</Resource></>;
}
