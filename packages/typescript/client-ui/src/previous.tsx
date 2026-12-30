import { useEffect, useState, type ReactNode } from 'react';
import { Check, CircleAlert, MonitorCheck } from 'lucide-react';
import type { Host, LocalStatus, PreviousChoices, PreviousResult, PreviousSummary } from '@cosyncing/client-core';
import { InstallServer } from './install-server';
import { Copy, Group } from './fields';
import { formatMessage, t, tr } from './i18n';
import { mac } from './keys';

const issues = {
  busy: 'The previous app was saving changes. Try again.',
  newer: 'This file needs a newer version of the desktop app.',
  unreadable: 'Could not read this file. Choose an undamaged database from the previous app.',
};
const counted = (one: string, many: string, count: number) => count === 1 ? t(one) : formatMessage(many, { count });

// One line for each thing that happened. Only the ones to act on are marked.
function Outcome({ result }: { result: PreviousResult }) {
  const added = result.servers.map(s => s.name);
  const left = (group: keyof PreviousChoices, reason: string) =>
    result.skipped.filter(s => s.group === group && s.reason === reason).reduce((n, s) => n + s.count, 0);
  const line = (title: string, hint?: string, act?: boolean): ReactNode =>
    <div key={title} className="setting outcome">{act ? <CircleAlert className="act"/> : <Check/>}<Copy title={title} hint={hint}/></div>;
  const kept = left('settings', 'existing'), drafts = left('drafts', 'existing');
  const missing = left('settings', 'missing') + left('drafts', 'missing'), full = left('drafts', 'full');
  return <div role="status">
    {!!added.length && line(counted('1 server added', '{count} servers added', added.length), added.join(', '))}
    {!!result.settings && line(counted('1 setting brought over', '{count} settings brought over', result.settings))}
    {!!result.drafts && line(counted('1 draft brought over', '{count} drafts brought over', result.drafts))}
    {result.servers.filter(s => s.needsSignIn).map(s => line(formatMessage('{name} needs you to sign in again', { name: s.name }),
      t('Its saved sign-in could not be read.'), true))}
    {result.blockedProxies.map(name => line(formatMessage('Proxy {name} needs its password again', { name }), t('Add it in Settings under Servers.'), true))}
    {result.conflicts.map(name => line(formatMessage('{name} was left out', { name }), t('A server with this address is already here, with a different identity.'), true))}
    {!!result.skippedAddresses && line(counted('1 address was left out', '{count} addresses were left out', result.skippedAddresses),
      t('They were switched off or cannot be used safely here.'), true)}
    {!!full && line(counted('1 draft did not fit', '{count} drafts did not fit', full), undefined, true)}
    {!!missing && line(counted('1 item belongs to a server that is not here', '{count} items belong to servers that are not here', missing))}
    {!!result.existing.length && line(t('Already here'), result.existing.join(', '))}
    {!!(kept || drafts) && line(t('What you changed here stays'), [kept && counted('1 setting', '{count} settings', kept),
      drafts && counted('1 draft', '{count} drafts', drafts)].filter(Boolean).join(', '))}
  </div>;
}

// Servers that came over by themselves, while the app was in use.
export function broughtOver(servers: PreviousResult['servers']) {
  const count = servers.length;
  const names = servers.map(({ name, needsSignIn }) => needsSignIn ? formatMessage('{name} needs you to sign in again', { name }) : name);
  return (count === 1 ? t('1 server added from the previous app') : formatMessage('{count} servers added from the previous app', { count })) + ' · ' + names.join(', ');
}

export function PreviousApp({ previous, first, finished, imported }: {
  previous: NonNullable<Host['previousApp']>;
  // The welcome screen has asked already, and shows nothing else at the end.
  first?: Promise<PreviousSummary | undefined>; finished?(): void; imported?: PreviousResult;
}) {
  const [data, show] = useState<PreviousSummary>();
  const [result, finish] = useState(imported);
  const [choices, select] = useState<PreviousChoices>({ servers: true, settings: true, drafts: true });
  const [reviewing, review] = useState(!!first);
  const [busy, pending] = useState(true);
  const [error, fail] = useState('');
  async function look(file = false, asked?: typeof first) {
    pending(true);
    fail('');
    try {
      const found = await (asked ?? previous.look(file ? 'file' : undefined));
      if (found || !file) show(found);
      if (file && found) review(true);
    } catch { fail(issues.unreadable); }
    finally { pending(false); }
  }
  useEffect(() => { if (!imported) void look(false, first); }, [previous]);
  const counts = { servers: data?.servers.length ?? 0, settings: data?.settings ?? 0, drafts: data?.drafts ?? 0 };
  const some = counts.servers + counts.settings + counts.drafts > 0;
  const choose = <button className={first ? 'quiet' : 'outline'} disabled={busy} onClick={() => void look(true)}>{t('Choose the file')}</button>;
  const problem = data?.issue ? t(issues[data.issue]) : error && t(error);
  // Nothing to offer: the welcome screen only keeps a way to point at the file.
  // Opening the password store can take a while, so say that it is looking.
  if (first && !some && !problem) return <p className="elsewhere">{busy ? t('Looking for the previous app…') : <>{t('Moving from the previous app?')} {choose}</>}</p>;
  const names = data?.servers.map(s => s.name).join(', ');
  const row = (key: keyof PreviousChoices, title: string, hint?: string) => counts[key] > 0 && <label className="setting pick">
    <input type="checkbox" checked={choices[key]} disabled={busy} onChange={e => select({ ...choices, [key]: e.target.checked })}/>
    <Copy title={title} hint={hint}/><small>{counts[key]}</small></label>;
  const nothing = !(Object.keys(counts) as (keyof PreviousChoices)[]).some(key => counts[key] && choices[key]);
  return <Group title={t('Continue from the previous app')} hint={some && reviewing && !result ? [t('The previous app keeps everything, and nothing already here is replaced.'),
    mac && counts.servers && t('macOS asks for your login password for each sign-in. Its dialog names “security”, a part of macOS.')].filter(Boolean).join(' ') : undefined}>
    {result ? <><Outcome result={result}/>
      <div className="setting-actions"><button className="primary" onClick={() => location.reload()}>{tr('done')}</button></div></> : <>
      {problem && <div className="setting outcome" role="alert"><CircleAlert className="act"/><Copy title={problem}/>
        {data?.issue === 'busy' && <button className="outline" disabled={busy} onClick={() => void look()}>{t('Retry')}</button>}{choose}</div>}
      {!problem && some && !reviewing && <div className="setting"><Copy title={t('Found on this computer')} hint={[
        counts.servers && counted('1 server', '{count} servers', counts.servers), counts.settings && counted('1 setting', '{count} settings', counts.settings),
        counts.drafts && counted('1 draft', '{count} drafts', counts.drafts)].filter(Boolean).join(', ')}/>
        <button className="outline" onClick={() => review(true)}>{tr('review')}</button></div>}
      {!problem && !some && <div className="setting"><Copy title={t(busy ? 'Looking for the previous app…' : 'Nothing found on this computer')}
        hint={busy ? undefined : t('Its data is in the file cosyncing_client.sqlite.')}/>{choose}</div>}
      {some && reviewing && <>
        {row('servers', t('Servers and sign-ins'), names + (data!.proxies ? ' · ' + counted('1 proxy', '{count} proxies', data!.proxies) : ''))}
        {row('settings', tr('settingsTitle'), t('Appearance, language, notifications and how conversations look'))}
        {row('drafts', t('Drafts'), t('Messages you wrote but did not send'))}
        <div className="setting-actions"><button className="primary" disabled={busy || nothing} onClick={async () => {
          pending(true);
          fail('');
          try { finish(await previous.take(choices)); finished?.(); }
          catch { fail('Could not save the import. Check available space.'); }
          finally { pending(false); }
        }}>{t(busy ? 'Bringing over…' : 'Bring over')}</button>{!first && choose}</div></>}
    </>}
  </Group>;
}

// The server on this very computer, when it runs and is not connected yet.
export function LocalServer({ local, known, first, working }: {
  local: NonNullable<Host['localServer']>; known?: boolean; first?: Promise<LocalStatus>; working?(now: boolean): void;
}) {
  const [status, see] = useState<LocalStatus>();
  const [busy, pending] = useState(false);
  const [failed, fail] = useState(false);
  useEffect(() => {
    if (known) return;
    let changed = false;
    const stop = local.listen(progress => {
      changed = true;
      if (progress) see({ found: false, canInstall: false, progress });
      else void local.look().then(see);
    });
    void (first ?? local.look()).then(value => { if (!changed) see(value); }, () => see(undefined));
    return stop;
  }, [local, known, first]);
  useEffect(() => { working?.(status?.progress?.state === 'running' || status?.progress?.state === 'done'); }, [status]);
  if (!status || known) return null;
  if (status.canInstall || status.progress) return <InstallServer local={local} progress={status.progress}/>;
  if (!status.found) return null;
  return <Group><div className="setting"><MonitorCheck/><Copy title={t('cosyncing is running on this computer')}
    hint={failed ? t('Could not pair. Check the local server and unlock credential storage.') : t('Connect without an address or a token.')}/>
    <button className="primary" disabled={busy} onClick={async () => {
      pending(true);
      fail(false);
      try { await local.connect(); }
      catch { fail(true); }
      finally { pending(false); }
    }}>{busy ? t('Connecting…') : t('Connect')}</button></div></Group>;
}

// Before the first server. What needs no typing comes first.
export function Welcome({ host, children, imported }: { host: Host; children?: ReactNode; imported?: PreviousResult }) {
  const [asked] = useState(() => imported ? {} : { previous: host.previousApp?.look(), local: host.localServer?.look() });
  const [ready, show] = useState(!asked.previous && !asked.local);
  const [finished, finish] = useState(!!imported);
  const [working, work] = useState(false);
  // Wait a moment for the answers, so the form does not move under the pointer.
  useEffect(() => {
    const timer = setTimeout(() => show(true), 1200);
    void Promise.allSettled([asked.previous, asked.local]).then(() => show(true));
    return () => clearTimeout(timer);
  }, []);
  return <main className="welcome"><img src="./cosyncing-lockup-horizontal.svg" alt="cosyncing"/>
    <img src="./cosyncing-lockup-horizontal-reverse.svg" alt="cosyncing"/>
    <div className="starts" style={{ visibility: ready ? undefined : 'hidden' }}>
      <h1>{t(finished ? 'Ready to continue' : working ? 'Setting up this computer' : 'Connect to a server')}</h1>
      {!finished && host.localServer && <LocalServer local={host.localServer} first={asked.local} working={work}/>}
      {host.previousApp && !working && <PreviousApp previous={host.previousApp} first={asked.previous} imported={imported} finished={() => finish(true)}/>}
      {!finished && !working && <><h2>{t('Or enter an address')}</h2>{children}</>}
    </div></main>;
}
