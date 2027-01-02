import { app } from 'electron';
import { randomBytes } from 'node:crypto';
import { Agent, ProxyAgent, type Dispatcher } from 'undici';
import { openSocket, recheckStreams } from './stream-health';
import { credentialHeaders, originOf, type Endpoint, type Profile } from '@cosyncing/broker-client';
import type { RouteEdit, RouteStatus } from '@cosyncing/client-core';
import { verifySignature } from '@cosyncing/crypto';
import { BROKER_CONTRACT_REVISION, CLIENT_MINIMUM_BROKER_CONTRACT_REVISION, BROKER_CONTRACT_SURFACE_HASH,
  evaluateBrokerClientCompatibility, type ServerRouteConnectionCheck, type ServerRouteIdentityProof } from '@cosyncing/protocol';

type Address = { origin: string; proxyId?: string };
type Connection = { origin: string; proxy?: string; authorization?: string };
export type Proxy = { id: string; name: string; origin: string; sealed?: string; authorization?: string; locked?: boolean };
export const proxies = new Map<string, Proxy>();
export type Binding = Pick<ServerRouteConnectionCheck, 'identityPublicKey' | 'principalId' | 'authGeneration'>;
type Policy = { binding: Omit<Binding, 'authGeneration'> & { authGeneration?: number }; addresses: Address[]; fixed?: string };
export type Access = Profile & { boundKey?: string; policy?: Policy };
const contract = { revision: BROKER_CONTRACT_REVISION, minimumBrokerRevision: CLIENT_MINIMUM_BROKER_CONTRACT_REVISION,
  surfaceHash: BROKER_CONTRACT_SURFACE_HASH };
const params = { clientVersion: 'desktop-' + app.getVersion(), contractRevision: String(contract.revision),
  minimumBrokerRevision: String(contract.minimumBrokerRevision), contractSurfaceHash: contract.surfaceHash };
class Rejected extends Error {}
export const local = (url: string) => ['127.0.0.1', '[::1]', 'localhost'].includes(new URL(url).hostname);
function address(edit: Extract<RouteEdit, { action: 'add' | 'proxy' }>, primary: string): Address {
  const origin = originOf(edit.origin);
  if (!origin.startsWith('https:') && (primary.startsWith('https:') || !local(origin) || edit.proxyId)) {
    throw Error('Use HTTPS for alternate addresses outside localhost or through a proxy.');
  }
  if (edit.proxyId && !proxies.has(edit.proxyId)) throw Error('Unknown proxy.');
  return { origin, proxyId: edit.proxyId || undefined };
}

// Undici, also behind the built-in WebSocket, inflates a whole connection with one
// stream that stops at a final DEFLATE block. The server ends every compressed
// message with one, so later messages arrive empty. Do not offer compression.
const uncompressed: Dispatcher.DispatcherComposeInterceptor = dispatch => (options, handler) =>
  dispatch({ ...options, headers: Object.fromEntries(Object.entries(options.headers ?? {})
    .filter(([name]) => name.toLowerCase() !== 'sec-websocket-extensions')) }, handler);

// Undici frees a connection one turn after its response. Without that turn the
// next request finds it busy and opens another.
const settled: Dispatcher.DispatcherComposeInterceptor = dispatch => (options, handler) => {
  setImmediate(() => dispatch(options, handler));
  return true;
};

// A new connection takes several round trips, which over a relay is seconds. Keep
// one for longer than the workspace waits between two reads of the session list,
// and shorter than a broker does (4 minutes).
const idle = { keepAliveTimeout: 60000 };
const pools = new Set<() => void>();
// After sleep or on another network an open connection may be dead without a sign.
export function recheckConnections() {
  recheckStreams();
  for (const reopen of pools) reopen();
}

function proxyAgent(uri: string, authorization?: string) {
  if (uri.startsWith('socks5:') && authorization) {
    const auth = Buffer.from(authorization.slice(6), 'base64').toString();
    const split = auth.indexOf(':');
    const options = { ...idle, uri, username: auth.slice(0, split), password: auth.slice(split + 1) };
    return new ProxyAgent(options);
  }
  return new ProxyAgent({ ...idle, uri, token: authorization });
}

// Check the public, scan-independent endpoint on a fresh connection through
// the same proxy. A stale keep-alive must not condemn the entire address.
async function healthy({ origin, proxy, authorization }: Connection, lifetime: AbortSignal) {
  const dispatcher = proxy ? proxyAgent(proxy, authorization) : new Agent();
  try {
    const options = { method: 'HEAD', dispatcher, redirect: 'error', credentials: 'omit', cache: 'no-store',
      signal: AbortSignal.any([lifetime, AbortSignal.timeout(2000)]) } as const;
    return (await fetch(origin + '/api/health', options)).ok;
  } catch { return false; }
  finally { void dispatcher.destroy(); }
}

// The dispatcher belongs to one address, for its requests and its sockets: a
// session starts on the connection that its ticket used. Proxy authorization is
// only used for the CONNECT tunnel. It must never enter broker headers or
// renderer storage.
function transport({ origin, proxy, authorization }: Connection, lifetime: AbortSignal, invalidate: (failed: boolean) => Promise<void>,
  retired?: AbortSignal): Endpoint {
  const open = () => proxy ? proxyAgent(proxy, authorization) : new Agent(idle);
  let dispatcher = open();
  // Requests under way may finish on the connections they have.
  function reopen() {
    const old = dispatcher;
    dispatcher = open();
    void old.close();
  }
  pools.add(reopen);
  lifetime.addEventListener('abort', () => { pools.delete(reopen); void dispatcher.destroy(); }, { once: true });
  const send = (path: string, init: RequestInit) => fetch(origin + path, { ...init, dispatcher: dispatcher.compose(settled) } as RequestInit);
  // A socket takes its connection along. Open the next one for the next session.
  function refill() {
    void send('/api/health', { redirect: 'error', credentials: 'omit', cache: 'no-store', signal: lifetime })
      .then(response => response.arrayBuffer()).catch(() => {});
  }
  return {
    origin, retired, disconnected: () => invalidate(false), unreachable: () => invalidate(true),
    async fetch(path, init) {
      lifetime.throwIfAborted();
      const signal = init.signal ? AbortSignal.any([lifetime, init.signal]) : lifetime;
      try {
        const response = await send(path, { ...init, signal });
        if (response.status >= 500) void invalidate(false);
        return response;
      } catch {
        // The caller handles its deadline, including timeouts after headers.
        if (!init.signal?.aborted && !lifetime.aborted) await invalidate(true);
        throw Error('Could not reach this address.');
      }
    },
    socket(path) {
      lifetime.throwIfAborted();
      const url = origin.replace(/^http/, 'ws') + path;
      const socket = openSocket(url, dispatcher.compose(settled, uncompressed), () => { void invalidate(true); }, refill);
      const close = () => socket.close();
      lifetime.addEventListener('abort', close, { once: true });
      socket.addEventListener('close', () => lifetime.removeEventListener('abort', close), { once: true });
      return socket;
    },
  };
}

async function verifyRoute(endpoint: Endpoint, access: Access, id: string, signal: AbortSignal, signed?: (key: string) => void): Promise<Binding> {
  const { origin } = endpoint;
  const nonce = randomBytes(32).toString('base64url');
  async function request<T>(path: string, body?: unknown, authenticated = true): Promise<T> {
    const headers = authenticated ? credentialHeaders(access, id) : {};
    const response = await endpoint.fetch(path, { redirect: 'error', credentials: 'omit', cache: 'no-store', signal,
      ...(body ? { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) } : { headers }) });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      if (authenticated && [401, 403].includes(response.status)) throw new Rejected('Access denied.');
      throw Error('Check advertised addresses and server availability.');
    }
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.byteLength) > 32768) { await reader.cancel(); throw Error('Unexpected response.'); }
      parts.push(value);
    }
    try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
    catch { throw Error('Unexpected response.'); }
  }
  const proof = await request<ServerRouteIdentityProof>('/api/connection/identity-proof', { nonce, origin }, false);
  const { identityPublicKey, issuedAt, expiresAt } = proof;
  const expected = access.policy?.binding;
  const key = expected?.identityPublicKey ?? access.boundKey;
  // Canonical server-routes-v1 challenge bytes, also used by the Flutter client.
  const bytes = Buffer.from(JSON.stringify(['cosyncing/server-routes-v1', nonce, origin, identityPublicKey, issuedAt, expiresAt]));
  const now = Date.now();
  if (proof.version !== 1 || proof.origin !== origin || proof.nonce !== nonce || (key && key !== identityPublicKey) ||
      !Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) || issuedAt > now + 5000 ||
      expiresAt < now || expiresAt <= issuedAt || expiresAt - issuedAt > 15000 ||
      !verifySignature(identityPublicKey, bytes, proof.signature)) throw new Rejected('Server identity mismatch.');
  signed?.(identityPublicKey);
  // Only after the challenge has passed can this address receive a credential.
  const check = await request<ServerRouteConnectionCheck>('/api/connection/check');
  const { principalId, authGeneration } = check;
  if (check.capability !== 'server-routes-v1' || check.identityPublicKey !== identityPublicKey ||
      !principalId || !Number.isSafeInteger(authGeneration) || !check.contract ||
      evaluateBrokerClientCompatibility(contract, check.contract).status === 'hard-incompatible' ||
      (expected && (expected.principalId !== principalId || expected.authGeneration !== undefined && expected.authGeneration !== authGeneration))) {
    throw new Rejected('Incompatible server or account.');
  }
  // Tokenless loopback sessions don't use WebSocket tickets.
  if (!access.token && local(origin)) return { identityPublicKey, principalId, authGeneration };
  const { wsAuthTicket } = await request<{ wsAuthTicket: string }>('/api/ws-auth-tickets', { audience: 'connection-check', params });
  if (!wsAuthTicket) throw Error('Could not check WebSocket access.');
  signal.throwIfAborted();
  const socket = endpoint.socket('/api/connection/check/ws?wsAuthTicket=' + encodeURIComponent(wsAuthTicket));
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = () => reject(Error('Could not check WebSocket access.'));
      signal.addEventListener('abort', fail, { once: true });
      socket.onclose = socket.onerror = fail;
      socket.onmessage = event => {
        try {
          const ready = JSON.parse(event.data);
          if (ready.kind !== 'connection-check' || ready.capability !== check.capability ||
              ready.identityPublicKey !== identityPublicKey || ready.principalId !== principalId ||
              ready.authGeneration !== authGeneration || !ready.compatibility ||
              ready.compatibility.status === 'hard-incompatible') throw Error();
          resolve();
        } catch { reject(new Rejected('WebSocket identity mismatch.')); }
      };
    });
  } finally { socket.close(); }
  return { identityPublicKey, principalId, authGeneration };
}

export class Routes {
  private lifetime = new AbortController();
  private endpoints = new Map<string, Endpoint>();
  private times = new Map<string, number>();
  private active?: Endpoint;
  private failed?: string;
  private until = 0;
  private pending?: Promise<Endpoint>;
  private checking?: Promise<void>;
  private confirmed?: Binding;
  private busy = false;
  constructor(readonly access: Access, private id: string) {}
  private endpoint(address: Address) {
    this.lifetime.signal.throwIfAborted();
    let endpoint = this.endpoints.get(address.origin);
    if (!endpoint) {
      const policy = this.access.policy;
      const retire = policy && !policy.fixed ? new AbortController() : undefined;
      const lifetime = retire ? AbortSignal.any([this.lifetime.signal, retire.signal]) : this.lifetime.signal;
      const profile = address.proxyId ? proxies.get(address.proxyId) : undefined;
      if (address.proxyId && (!profile || profile.locked || profile.sealed && !profile.authorization)) throw Error('Proxy sign-in required');
      const connection = { origin: address.origin, proxy: profile?.origin, authorization: profile?.authorization };
      endpoint = transport(connection, lifetime, async failed => {
        if (this.active !== endpoint) return;
        if (!failed) { this.until = 0; return; }
        if (!retire || lifetime.aborted) return;
        // Several polls and sockets can fail together. Retire only the
        // generation we checked, and only if a separate probe also failed.
        return this.checking ??= healthy(connection, lifetime).then(ok => {
          if (ok || lifetime.aborted || this.active !== endpoint) return;
          this.active = undefined;
          this.failed = address.origin;
          this.endpoints.delete(address.origin);
          retire.abort();
        }).finally(() => { this.checking = undefined; });
      }, retire?.signal);
      this.endpoints.set(address.origin, endpoint);
    }
    return endpoint;
  }
  get key() { return this.access.policy?.binding.identityPublicKey ?? this.access.boundKey; }
  get addresses(): Address[] { return this.access.policy?.addresses ?? [{ origin: this.access.origin }]; }
  original() {
    const address = this.addresses.find(a => a.origin === this.access.origin);
    if (!address) throw Error('Unknown address.');
    return this.endpoint(address);
  }
  // An expired credential does not invalidate a signed identity. Only a
  // successful connection check can nominate the credential to keep.
  async identify(renew?: Access) {
    const fixed = this.access.policy?.fixed;
    let key: string | undefined;
    const signal = AbortSignal.timeout(8000);
    for (const address of this.addresses) {
      if (fixed && fixed !== address.origin) continue;
      try {
        const binding = await verifyRoute(this.endpoint(address), renew ?? this.access, this.id, signal, value => { key = value; });
        return { key, binding };
      } catch (error) {
        if (error instanceof Rejected) return { key, binding: undefined };
        if (signal.aborted) break;
      }
    }
    return { key: key ?? this.key, binding: undefined };
  }
  private async probe(endpoint: Endpoint) {
    const start = performance.now();
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(8000)]);
    const binding = await verifyRoute(endpoint, this.access, this.id, signal);
    signal.throwIfAborted();
    this.times.set(endpoint.origin, Math.round(performance.now() - start));
    return { endpoint, binding };
  }
  private async recover(policy: Policy) {
    // Renew the working address in place. A failed path is a last resort,
    // even when it happens to be the original configured address.
    const priority = ({ origin }: Address) => origin === this.active?.origin ? -1 : origin === this.failed ? 1 : 0;
    for (const address of [...policy.addresses].sort((a, b) => priority(a) - priority(b))) {
      if (policy.fixed && address.origin !== policy.fixed) continue;
      try {
        const { endpoint, binding } = await this.probe(this.endpoint(address));
        // Flutter persists the identity and principal, but learns this generation at connection time.
        policy.binding.authGeneration ??= binding.authGeneration;
        endpoint.retired?.throwIfAborted();
        this.active = endpoint;
        this.until = Date.now() + 60000;
        return endpoint;
      } catch (error) {
        this.lifetime.signal.throwIfAborted();
        if (error instanceof Rejected || policy.fixed) throw error;
        if (this.active?.origin === address.origin) await this.active.unreachable?.();
      }
    }
    throw Error('No verified address is available.');
  }
  async current(): Promise<Endpoint> {
    const { policy } = this.access;
    if (!policy) return this.endpoint(this.access);
    if (this.checking) await this.checking;
    const left = this.until - Date.now();
    if (!this.active || left <= 0) return this.renew(policy);
    // Nobody has to wait for a check that is renewed before it runs out. Whoever
    // asks now goes first and gets the open connection.
    if (left < 20000) setImmediate(() => { void this.renew(policy).catch(() => {}); });
    return this.active;
  }
  private renew(policy: Policy) {
    return this.pending ??= this.recover(policy).catch(error => {
      this.until = 0;
      throw error;
    }).finally(() => { this.pending = undefined; });
  }
  destroy() { this.lifetime.abort(); }
  private status(): RouteStatus {
    const { policy } = this.access;
    return {
      origins: this.addresses.map(({ origin, proxyId }) =>
        ({ origin, proxyId, ms: this.times.get(origin) })),
      active: policy ? this.active?.origin : this.access.origin, fixed: policy ? policy.fixed : this.access.origin,
      key: (policy?.binding ?? this.confirmed)?.identityPublicKey,
    };
  }
  async edit(edit: RouteEdit, save: (access: Access, routes: Routes) => Promise<void>): Promise<RouteStatus> {
    if (edit.action === 'list') return this.status();
    if (this.busy) throw Error('Address verification is in progress.');
    this.busy = true;
    try {
      if (edit.action === 'verify') {
        this.confirmed = (await this.probe(this.original())).binding;
        return this.status();
      }
      const { policy, origin } = this.access;
      const binding = policy?.binding ?? this.confirmed;
      if (!binding) throw Error('Verify the original server first.');
      let addresses = policy?.addresses ?? [{ origin }];
      let fixed = policy ? policy.fixed : origin;
      if (edit.action === 'add') {
        if (edit.key !== binding.identityPublicKey) throw Error('Confirm the server key.');
        const added = address(edit, origin);
        if (addresses.length >= 5 || addresses.some(a => a.origin === added.origin)) throw Error('Use up to five distinct addresses.');
        addresses = [...addresses, added];
      } else if (edit.action === 'proxy' && addresses.some(a => a.origin === edit.origin)) {
        const updated = address(edit, origin);
        addresses = addresses.map(a => a.origin === edit.origin ? updated : a);
      } else if (edit.action === 'remove' && edit.origin !== origin) {
        addresses = addresses.filter(a => a.origin !== edit.origin);
        if (fixed === edit.origin) fixed = undefined;
      } else if (edit.action === 'select' && addresses.some(a => a.origin === edit.origin)) fixed = edit.origin;
      else if (edit.action === 'automatic') fixed = undefined;
      else throw Error('Unknown address.');
      const access = { ...this.access, policy: { addresses, fixed, binding } };
      const next = new Routes(access, this.id);
      const cancel = () => next.destroy();
      this.lifetime.signal.addEventListener('abort', cancel, { once: true });
      try {
        if (edit.action === 'add' || edit.action === 'proxy') await next.probe(next.endpoint(address(edit, origin)));
        await next.current();
        await save(access, next);
        this.lifetime.signal.removeEventListener('abort', cancel);
        this.destroy();
        return next.status();
      } catch (error) { next.destroy(); throw error; }
      finally { this.lifetime.signal.removeEventListener('abort', cancel); }
    } finally { this.busy = false; }
  }
}
