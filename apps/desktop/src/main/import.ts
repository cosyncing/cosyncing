import type { BrowserWindow } from 'electron';
import type { DatabaseSync } from 'node:sqlite';
import { originOf } from '@cosyncing/broker-client';
import type { PreviousResult, PreviousSummary } from '@cosyncing/client-core';
import { database, snapshot } from './flutter-storage';
import { local, type Access, type Proxy } from './routes';

type Server = {
  id: string; name: string; scope: string; access: Access; credential?: string; skipped: number;
};
type Draft = { server: string; key: string; text: string };
type Setting = { group: 'display' | 'language' | 'notify' | 'types' | 'muted' | 'filters';
  key: string; value: unknown; server?: string };
export type Previous = {
  installed?: boolean;
  servers: Server[]; proxies: (Proxy & { credential?: string })[]; active?: string;
  settings: Setting[]; drafts: Draft[]; issue?: PreviousSummary['issue'];
};
const encode = encodeURIComponent;

function preferences(rows: Map<string, string>, servers: Server[]) {
  const settings: Setting[] = [];
  function display(key: string, value: unknown) {
    if (value !== undefined) settings.push({ group: 'display', key, value });
  }
  const size = new Map([['system', 15], ['small', 13], ['standard', 15], ['large', 17], ['extraLarge', 20]]);
  display('scale', size.get(rows.get('ui_text_scale') ?? ''));
  const theme = rows.get('ui_theme_mode'), density = rows.get('ui_density'), language = rows.get('ui_locale');
  if (theme && ['dark', 'light', 'system'].includes(theme)) display('theme', theme);
  if (density && ['compact', 'comfortable', 'spacious'].includes(density)) display('density', density);
  if (language !== undefined && ['', 'en', 'zh', 'ja', 'ko', 'es'].includes(language)) {
    settings.push({ group: 'language', key: '', value: language });
  }
  for (const [key, target] of [['ui_show_debug_views', 'debug'], ['show_background_sessions', 'background'],
    ['show_vscode_sessions', 'ide']] as const) {
    const value = rows.get(key);
    if (value === 'true' || value === 'false') display(target, value === 'true');
  }
  const conversation = JSON.parse(rows.get('conversation_display') ?? '{}');
  if ([14, 15, 17, 19].includes(conversation.fontSize)) display('message', conversation.fontSize);
  if ([8, 12, 20].includes(conversation.messageSpacing)) display('spacing', conversation.messageSpacing);
  if (typeof conversation.readingWidth === 'boolean') display('conversationWidth', conversation.readingWidth ? 'narrow' : 'full');
  if (rows.has('tool_visibility_v1') || rows.has('tool_display_mode')) {
    const tools = JSON.parse(rows.get('tool_visibility_v1') ?? 'null');
    const final = tools ? tools.final === true : rows.get('tool_display_mode') === 'final-messages-only';
    display('hideTools', tools ? tools.hide === true : final);
    display('finalOnly', final);
    for (const [name, hidden] of Object.entries(tools?.overrides ?? {})) {
      const [scope, tool, session] = JSON.parse(name);
      const server = servers.find(s => s.scope === scope);
      if (server && typeof hidden === 'boolean' && typeof tool === 'string' && typeof session === 'string') {
        settings.push({ group: 'filters', server: server.id, key: JSON.stringify([tool, session]),
          value: hidden ? final ? 'answers' : 'concise' : 'full' });
      }
    }
  }
  const enabled = rows.get('local_session_notifications_enabled');
  if (enabled === 'true' || enabled === 'false') settings.push({ group: 'notify', key: 'enabled', value: enabled === 'true' });
  for (const [key, value] of rows) {
    const type = /^notification_type:([a-z][a-z_]+)$/.exec(key)?.[1];
    if (type && /^[01](,[01]){0,2}$/.test(value)) {
      const rule = Object.fromEntries(value.split(',').map((v, i) => [['enabled', 'sound', 'title'][i], v === '1']));
      settings.push({ group: 'types', key: type, value: rule });
    }
  }
  for (const server of servers) {
    if ([server.id, server.scope].some(id => rows.get('attention_feed_enabled_profile:' + Buffer.from(id).toString('base64url')) === 'false')) {
      settings.push({ group: 'muted', key: '', value: true, server: server.id });
    }
  }
  return settings;
}

type Address = { id: string; origin: string; order: number; enabled: boolean; verifiedIdentity?: string; proxyId?: string };
function read(db: DatabaseSync): Previous {
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (version > 21) throw Error('newer');
  if (version < 4 || db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw Error();
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND rootpage>0").all().map(r => r.name));
  const required = ['app_setting_rows', 'broker_profile_rows'];
  if (version >= 13) required.push('session_draft_rows');
  if (version >= 20) required.push('broker_route_servers', 'broker_proxy_profiles');
  if (required.some(name => !tables.has(name))) throw Error();
  const rows = new Map<string, string>();
  for (const { key, value } of db.prepare('SELECT key,value FROM app_setting_rows WHERE length(value)<=1048576').iterate()) {
    if (typeof key === 'string' && typeof value === 'string') rows.set(key, value);
  }
  const proxies: Previous['proxies'] = [];
  if (version >= 20) for (const row of db.prepare('SELECT id,payload FROM broker_proxy_profiles').iterate()) {
    const { id, name, protocol, host, port, credentialKey } = JSON.parse(String(row.payload));
    if (credentialKey != null && typeof credentialKey !== 'string' || typeof id !== 'string' || id !== row.id || !id || typeof name !== 'string' || !name ||
        !['http', 'socks5'].includes(protocol) || typeof host !== 'string' || /[\s/@?#\\]/.test(host) ||
        !Number.isInteger(port) || port < 1 || port > 65535) throw Error();
    const address = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
    const origin = protocol + '://' + new URL('http://' + address).hostname + ':' + port;
    proxies.push({ id: 'flutter-' + id, name, origin, credential: credentialKey || undefined });
  }
  const servers: Server[] = [];
  const query = version >= 20 ? 'SELECT p.*,r.payload FROM broker_profile_rows p LEFT JOIN broker_route_servers r ' +
    'ON r.profile=p.id AND r.incarnation=p.incarnation_id' : 'SELECT * FROM broker_profile_rows';
  for (const row of db.prepare(query + ' ORDER BY last_used_at DESC, created_at DESC').iterate()) {
    const { id, display_name: name, base_uri, incarnation_id: generation, credential_key: key } = row;
    if (typeof id !== 'string' || !id || typeof name !== 'string' || typeof base_uri !== 'string' ||
        key != null && typeof key !== 'string') throw Error();
    const base = originOf(base_uri);
    const access: Access = { origin: base };
    let endpoint = base, skipped = 0;
    if (row.payload != null) {
      const route = JSON.parse(String(row.payload));
      if (route.version !== 1) throw Error('newer');
      if (route.profileId !== id || route.incarnation !== generation || originOf(route.legacyOrigin) !== base) throw Error();
      const { identityPublicKey, principalId } = route;
      if (!['fixed', 'automatic'].includes(route.mode) || identityPublicKey && typeof identityPublicKey !== 'string' ||
          principalId && typeof principalId !== 'string') throw Error();
      const addresses: Address[] = route.addresses;
      if (identityPublicKey && principalId) {
        endpoint = 'server:' + encode(identityPublicKey) + ':' + encode(principalId);
        const fixed = route.mode === 'fixed';
        const first = fixed ? route.fixedRouteId : route.lastSuccessfulRouteId;
        const approved = addresses.filter(a => a.enabled && (a.verifiedIdentity === identityPublicKey ||
          !a.verifiedIdentity && originOf(a.origin) === base)).sort((a, b) => Number(b.id === first) - Number(a.id === first) || a.order - b.order);
        const paths: { origin: string; proxyId?: string }[] = [];
        for (const a of approved) {
          const origin = originOf(a.origin);
          if (!origin.startsWith('https:') && (base.startsWith('https:') || a.proxyId || origin !== base && !local(origin))) continue;
          if (!paths.some(p => p.origin === origin)) paths.push({ origin, proxyId: a.proxyId ? 'flutter-' + a.proxyId : undefined });
        }
        if (!paths.length || fixed && paths[0]!.origin !== originOf(addresses.find(a => a.id === first)!.origin)) throw Error();
        access.origin = paths[0]!.origin;
        access.policy = { binding: { identityPublicKey, principalId }, addresses: paths, fixed: fixed ? access.origin : undefined };
        skipped = addresses.length - paths.length;
      } else if (addresses.length !== 1 || addresses[0]?.proxyId || !addresses[0]?.enabled || originOf(addresses[0].origin) !== base) {
        throw Error();
      }
    }
    const scope = version < 18 ? id : encode(id) + '@' + encode(endpoint) + (generation ? '#' + encode(String(generation)) : '');
    if (key) access.peer = key.startsWith('broker-peer-token:');
    servers.push({ id, name: name || new URL(base).host, scope, access, credential: key || undefined, skipped });
  }
  const drafts: Draft[] = [];
  if (version >= 13) for (const row of db.prepare('SELECT broker_profile_id,tool,session_id,draft_text FROM session_draft_rows ' +
    "WHERE draft_text<>'' AND submitted_client_message_id IS NULL").iterate()) {
    const server = servers.find(s => s.scope === row.broker_profile_id);
    if (server && typeof row.tool === 'string' && typeof row.session_id === 'string' && typeof row.draft_text === 'string') {
      drafts.push({ server: server.id, key: JSON.stringify([row.tool, row.session_id]), text: row.draft_text });
    }
  }
  return { servers, proxies, settings: preferences(rows, servers), drafts, active: rows.get('active_broker_profile_id') };
}

export async function discover(window?: BrowserWindow): Promise<Previous | undefined> {
  try {
    const path = await database(window);
    if (!path) return;
    return { ...await snapshot(path, !window, read), installed: !window };
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    return { servers: [], proxies: [], drafts: [], settings: [], issue: code === 'newer' || code === 'busy' ? code : 'unreadable' };
  }
}

export function summary(data: Previous): PreviousSummary {
  return { servers: data.servers.map(({ name }) => ({ name })),
    proxies: data.proxies.length, drafts: data.drafts.length, settings: data.settings.length, issue: data.issue };
}

export type Transfer = {
  result: PreviousResult;
  names: Record<string, string>; active?: string; settings: Setting[]; drafts: Draft[];
};
