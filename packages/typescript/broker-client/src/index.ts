import {
  BROKER_CONTRACT_REVISION, CLIENT_MINIMUM_BROKER_CONTRACT_REVISION,
  BROKER_CONTRACT_SURFACE_HASH, PRODUCT_IDENTITY, BROKER_CLIENT_MESSAGE_KINDS,
  BROKER_WIRE_FRAME_KINDS, type AgentMessage, type SessionInfo, type AttentionEventsPage,
  type FolderListing, type ScheduleCreate, type ScheduleUpdate, type ScheduleListResponse, type ScheduleAction, type CreateSessionRequest,
  type SessionConnectionAuthority, type ModelOption, type ModeOption, type SessionOwnerRevision,
  type BrokerClientCompatibility, type ClientMessageKind, type AgentRuntimeUpdateStatus, type CodexRuntimeUpdatePolicy,
  type UpdateInventory, type UpdateCheckResponse, type UpdatePlan, type UpdatePlanRequest, type UpdateJob,
  type UpdateJobSubmission, type UpdateHistoryEntry, type StorageInventory, type StorageReviewItem,
  type StorageCleanupJob, type StorageCleanupPlan,
} from '@cosyncing/protocol';

export type Ref = Pick<SessionInfo, 'id' | 'tool'>;
// Insecure LAN browser contexts lack randomUUID but still support getRandomValues.
export function newId(): string {
  if (crypto.randomUUID) return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
}
export type Profile = { origin: string; peer?: boolean; token?: string; offer?: string };
export type Attach = { since?: string; historyOnly?: boolean; mode?: 'observe' | 'live' | 'resume'; reason?: 'join-existing' | 'app-restore' | 'takeover' | 'create'; owner?: SessionOwnerRevision };
export type Frame =
  | { kind: 'hello'; compatibility: BrokerClientCompatibility }
  | { kind: 'session'; info: SessionInfo; authority?: SessionConnectionAuthority;
      joinExisting?: { ownerRevision: SessionOwnerRevision }; restoreDrive?: { reason: 'app-restore' } }
  | { kind: 'history'; messages: AgentMessage[]; olderCursor?: string; endCursor?: string; reset?: boolean; cursor?: string; attachTicket?: string;
      gap?: { message: string }; hasEarlier?: boolean; newerHistory?: boolean; truncated?: { shown: number; total: number } }
  | { kind: 'history-page'; messages: AgentMessage[]; cursor?: string; hasMore: boolean; clientMessageId?: string; direction?: 'newer' }
  | { kind: 'message'; message: AgentMessage; seq: number }
  | { kind: 'commands'; commands: Array<{ name: string; description?: string; kind?: 'action' | 'prompt' }> }
  | { kind: 'options'; models: ModelOption[]; modes?: ModeOption[]; agents: { name: string }[] }
  | { kind: 'draft'; text: string; revision: number; updateId?: string }
  | { kind: 'ack'; clientMessageId?: string; pending?: boolean; draftCleared?: boolean; draftRevision?: number }
  | { kind: 'nack' | 'error' | 'notice' | 'attach-conflict'; clientMessageId?: string; code?: string; message: string }
  | { kind: 'ended' | 'disconnected'; reason?: string; occupied?: boolean };
export type Outgoing = { kind: ClientMessageKind; clientMessageId?: string; [key: string]: unknown };
export type BrowserFile = { path: string; data: string; encoding: string; mimeType: string; truncated: boolean };
export type Directory = { path: string; entries?: { name: string; type: string }[]; stat: { path: string; type: string } };
export type Totals = { tokens: number; cost: number; requests: number };
export type Report = {
  timezone?: string | null; day?: { start: number; end: number }; range?: { from: string; to: string; recognized: boolean };
  totals: Totals & { tokensIn?: number | null; tokensOut?: number | null; tokensCache?: number | null };
  activeTime?: { activeMs: number | null; activeMsSum?: number | null; activeMsPct?: number | null; sessions?: number | null } | null;
  tools?: { tool: string; label: string | null; tokens: number; cost: number; requests: number | null;
    sessions?: number | null; activeMs?: number | null }[];
  topModelsByTokens?: ReportModel[]; topModelsByCost?: ReportModel[];
  // Names of projects go to the owner of the server only.
  projects?: { rows: (Totals & { project: string })[] } | null; projectsUnavailable?: string | null;
  daily?: (Totals & { date: string; intensity?: number | null })[] | null;
  streaks?: { activeDays: number | null; currentStreak: number | null } | null;
  weekday?: { buckets: (Totals & { weekday: number })[] } | null;
  hourly?: { buckets: (Totals & { hour: number })[] } | null; sourceErrors?: unknown[];
  comparison?: { tokensPct?: number | null; costPct?: number | null; requestsPct?: number | null;
    tokensPrev?: number | null; costPrev?: number | null; requestsPrev?: number | null } | null;
};
type ReportModel = { name: string; tokens: number; cost: number; requests: number | null };
export type Agent = { id: string; displayName: string; canCreateSession?: boolean;
  canSelectModelAtCreation?: boolean; canSelectPermissionModeAtCreation?: boolean;
  canFork?: boolean; canClone?: boolean; canTranscriptExport?: boolean };
export type Health = {
  status?: string; machine?: string; principal?: { kind?: string };
  features?: { httpWorkspaceBrowsing?: boolean; httpFilesOutsideWorkspace?: boolean; pins?: boolean }; [key: string]: unknown;
};
// What the reader keeps above the list, in their order.
export type Pin = { kind: 'session'; tool: string; id: string } | { kind: 'project'; path: string };
export type Pins = { revision: number; items: Pin[] };
type RosterQuery = { window: '7d' | 'all'; refresh?: boolean; etag?: string };
export type Roster = { sessions: SessionInfo[]; revision?: number; complete?: boolean; etag?: string };
export type RosterBatch = {
  revision: number; resetRequired?: boolean;
  deltas: { revision: number; tool: string; sessionId: string; changedFields?: string[]; session?: SessionInfo; removed?: boolean }[];
};
type StorageScan = { scanId: string; state: string; inventoryId?: string };
type StorageFilter = { category: 'stored-files' | 'staging'; failedJob?: string };
export type Operations = {
  storage: [null, StorageInventory];
  storageScan: [string | null, StorageScan];
  storageItems: [StorageFilter & { inventoryId: string; cursor?: string }, { items: StorageReviewItem[]; nextCursor?: string }];
  storagePlan: [{ inventoryId: string; filter: StorageFilter }, StorageCleanupPlan];
  cleanup: [{ planId: string; idempotencyKey: string }, StorageCleanupJob];
  cleanupJob: [string, StorageCleanupJob];
  cancelCleanup: [string, StorageCleanupJob];
  // A conditional read returns null on 304. Never send unchanged rows
  // through desktop IPC, or share a validator between windows or profiles.
  roster: [boolean | RosterQuery, Roster | null];
  peers: [null, { peers: { peerId: string; label?: string; acceptedAt: string; roles: string[] }[] }];
  revoke: [string, unknown];
  offer: [{ clientLabel: string; brokerUrl: string }, { qr: string; expiresAt: string }];
  agents: [null, { agents: Agent[] }];
  models: [string, { models: ModelOption[] }];
  modes: [string, { modes: ModeOption[] }];
  create: [{ tool: string; options: CreateSessionRequest }, { session: SessionInfo; attachMode: 'live' | 'resume' }];
  rename: [Ref & { title: string }, unknown];
  fork: [Ref, { session?: SessionInfo }];
  clone: [Ref, { session?: SessionInfo }];
  prepareExport: [Ref, { nonce: string; confirm: {
    sessionId: string; tool: string; sessionTitle?: string; format: string; redactionMode: string;
    retentionMinutes: number; sizeCapBytes: number; tier: string;
  } }];
  exportTranscript: [Ref & { nonce: string }, { artifact: Extract<AgentMessage, { type: 'file-artifact' }> }];
  visibility: [Ref & { hidden: boolean }, unknown];
  pins: [null, Pins];
  // A conflict answers with the list as it is now.
  folders: [string, FolderListing];
  savePins: [{ baseRevision: number; items: Pin[] }, Pins & { conflict?: boolean }];
  files: [Ref & { path: string }, Directory];
  read: [Ref & { path: string }, BrowserFile];
  readWhole: [Ref & { path: string }, Uint8Array];
  download: [Ref & { path: string; transfer?: string }, Uint8Array | { size: number; saved: string }];
  revealDownload: [string, void];
  cancelDownload: [string, void];
  downloadProgress: [string, { received: number; total: number } | undefined];
  artifact: [Ref & { url: string }, Uint8Array];
  findFiles: [Ref & { query: string; partial?: boolean }, { matches: { path: string; type?: string }[]; partial?: boolean; truncated?: boolean }];
  upload: [Ref & { name: string; size: number; mimeType: string }, { uploadId: string }];
  chunk: [Ref & { uploadId: string; offset: number; chunk: Uint8Array }, { offset: number }];
  complete: [Ref & { uploadId: string }, { stagedRef: string }];
  uploadStatus: [Ref & { uploadId: string }, { offset: number }];
  discard: [Ref & { uploadId: string }, unknown];
  attention: [{ clientId: string; after?: number }, AttentionEventsPage];
  event: [{ id: string; clientId: string; revision: number; dismiss: boolean }, unknown];
  clearEvents: [{ clientId: string; events: { eventId: string; revision: number }[] }, { stale: unknown[] }];
  schedules: [null, ScheduleListResponse];
  schedule: [ScheduleCreate, unknown];
  editSchedule: [{ id: string; changes: ScheduleUpdate }, unknown];
  scheduleAction: [{ id: string; expectedRevision: number; action: ScheduleAction | 'cancel' }, unknown];
  usage: [{ from: string; to: string }, { data: Report; cachedAt: number; servedFromCache: boolean; recapUrl?: string }];
  quota: [null, { data: { enabled: boolean; providers?: Record<string, {
    plan?: string | null; status: string; status_at?: number | null; updated_at?: number | null;
    buckets?: { bucket: string; bucket_label?: string; remaining_percent?: number | null; resets_at?: number | null;
      account?: string; captured_at?: number; status?: string; unlimited?: boolean }[]
  }> } }];
  warnings: [boolean | null, { enabled: boolean }];
  health: [null, Health];
  version: [null, { version?: string }];
  restartAll: [null, unknown];
  browsing: [boolean, unknown];
  runtimes: [null | 'fresh', { updates: AgentRuntimeUpdateStatus[] }];
  restart: [string, unknown];
  policy: [CodexRuntimeUpdatePolicy | null, { codexUpdatePolicy: CodexRuntimeUpdatePolicy }];
  updates: [boolean, { inventory: UpdateInventory }];
  checkUpdates: [null, { check: UpdateCheckResponse }];
  updateHistory: [null, { history: UpdateHistoryEntry[] }];
  updatePlan: [Pick<UpdatePlanRequest, 'releaseId' | 'expected' | 'acknowledgements'>, { plan: UpdatePlan }];
  prepareUpdate: [UpdateJobSubmission, { job: UpdateJob }];
  applyUpdate: [{ id: string; idempotencyKey: string }, { job: UpdateJob }];
  cancelUpdate: [string, { job: UpdateJob }];
  updateJob: [string, { job: UpdateJob }];
};
export type Operation = keyof Operations;
export type Arguments<K extends Operation> = Operations[K][0];
export type Result<K extends Operation> = Operations[K][1];
export type Api = <K extends Operation>(op: K, args: Arguments<K>) => Promise<Result<K>>;
export type Stream = { send(frame: Outgoing): void; close(): void };
export interface Client {
  request: Api;
  waitForDeltas(after: number): { result: Promise<RosterBatch | null>; cancel(): void };
  attach(ref: Ref, options: Attach, receive: (event: Frame) => void): Stream;
}
// The broker explains a refusal in a small JSON body. Read a bounded amount
// and keep only its message: a proxy may answer with a whole page instead.
async function refusal(response: Response) {
  const fallback = 'Server declined this request (' + response.status + ').';
  const reader = response.body?.getReader();
  if (!reader) return fallback;
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (text.length < 8192) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    const body = JSON.parse(text) as { error?: unknown; message?: unknown } | null;
    const reason = [body?.message, body?.error].find(item => typeof item === 'string' && item.trim());
    return typeof reason === 'string' ? reason.trim().slice(0, 400) : fallback;
  } catch { return fallback; }
  finally { await reader.cancel().catch(() => {}); }
}
const encode = (part: string) => {
  if (typeof part !== 'string' || !part || part === '.' || part === '..') throw Error('Invalid identifier');
  return encodeURIComponent(part);
};
const pathOf = ({ id, tool }: Ref) => '/api/sessions/' + encode(tool) + '/' + encode(id);
export function originOf(value: string) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || url.pathname !== '/') throw Error('Enter a server origin without a path or credentials.');
  return url.origin;
}
export type DownloadHost = {
  write(path: string, chunks: AsyncIterable<Uint8Array>, signal: AbortSignal): Promise<{ size: number; saved: string }>;
  reveal(ticket: string): void;
};
export interface Endpoint {
  origin: string;
  fetch(path: string, init: RequestInit): Promise<Response>;
  socket(path: string): WebSocket;
  disconnected?(): void;
  // Automatic routes can retire a failed transport, including its sockets.
  retired?: AbortSignal;
  unreachable?(): Promise<void>;
}
export function credentialHeaders(profile: Profile, profileId?: string) {
  const headers: Record<string, string> = profile.token ?
    { [profile.peer ? 'x-cosyncing-peer-token' : PRODUCT_IDENTITY.tokenHeader]: profile.token } : {};
  if (profileId && profile.token) {
    headers['x-cosyncing-client-profile'] = profileId;
    headers['x-cosyncing-client-incarnation'] = profileId;
  }
  return headers;
}
export function connect(profile: Profile, profileId?: string, files?: DownloadHost,
  route?: () => Promise<Endpoint>): Client {
  const origin = originOf(profile.origin);
  const revision = String(BROKER_CONTRACT_REVISION);
  const headers = credentialHeaders(profile, profileId);
  const direct: Endpoint = {
    origin, fetch: (path, init) => fetch(origin + path, init),
    socket: path => new WebSocket(origin.replace(/^http/, 'ws') + path),
  };
  const endpoint = route ?? (() => Promise.resolve(direct));
  const downloads = new Map<string, { abort: AbortController; received: number; total: number }>();
  async function withDeadline<T>(target: Endpoint, ms: number, run: (signal: AbortSignal) => Promise<T>) {
    const timeout = AbortSignal.timeout(ms);
    try { return await run(timeout); }
    catch (error) {
      // Include timeouts while consuming the body. An explicit transfer
      // cancellation alone must never invalidate a route.
      if (timeout.aborted) await target.unreachable?.();
      throw error;
    }
  }
  type RequestOptions = { binary?: boolean; transfer?: string; name?: string; selected?: Endpoint; roster?: RosterQuery; wait?: AbortSignal };
  async function fetchBroker(path: string, method = 'GET', body?: unknown, options: RequestOptions = {}) {
    const { selected, roster, binary, transfer } = options;
    const destination = selected ?? await endpoint();
    const poll = method === 'GET' && (path.startsWith('/api/sessions?') ||
      path.startsWith('/api/attention-events?') || path === '/api/broker/health');
    // Forced discovery waits for a full adapter sweep, even on a healthy
    // connection. Only ordinary roster reads get the short polling budget.
    const scan = roster?.refresh || roster?.window === 'all';
    function attempt(target: Endpoint) {
      const ticket = route && path === '/api/ws-auth-tickets';
      const ms = options.wait ? 35000 : scan ? 90000 : target.retired && poll ? 5000 : ticket ? 10000 : path === '/api/broker/updates/jobs' ? 600000 :
        files && transfer ? 1800000 : binary ? 120000 : path.startsWith('/api/broker/updates/') ? 30000 : 20000;
      return withDeadline(target, ms, signal => fetchOnce(target, signal, path, method, body, options));
    }
    try {
      return await attempt(destination);
    } catch (error) {
      // Retry only discovery reads, once, through a freshly verified route.
      // Tickets, user actions and transfers may already have taken effect.
      if (poll && !selected && destination.retired?.aborted) {
        return attempt(await endpoint());
      }
      throw error;
    }
  }
  async function fetchOnce(destination: Endpoint, timeout: AbortSignal, path: string, method: string,
    body: unknown, { binary, transfer, name, roster, wait }: RequestOptions) {
    const active = transfer && downloads.get(transfer);
    const cancel = wait ?? (active && active.abort.signal);
    const validator = roster && !roster.refresh && roster.etag;
    const response = await destination.fetch(path, {
      method, redirect: 'error', credentials: 'omit', cache: 'no-store',
      headers: validator ? { ...headers, 'if-none-match': validator } :
        body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: cancel ? AbortSignal.any([timeout, cancel]) : timeout,
    });
    if (wait && [404, 405, 501].includes(response.status)) {
      await response.body?.cancel();
      return null;
    }
    if (response.status === 304 && validator) return null;
    if (!response.ok) {
      if (path === '/api/pins' && response.status === 409) return { ...await response.json() as Pins, conflict: true };
      if (path.startsWith('/api/storage') && [403, 404, 409].includes(response.status)) {
        await response.body?.cancel();
        throw Error('Storage ' + response.status);
      }
      if (response.status === 401) {
        await response.body?.cancel();
        throw Error('Server rejected the credential. Check access.');
      }
      throw Error(await refusal(response));
    }
    if (roster) {
      const data = await response.json() as Roster;
      if (!Array.isArray(data?.sessions)) throw Error('Invalid session list.');
      return { ...data, etag: data.complete === false ? undefined : response.headers.get('etag') ?? undefined };
    }
    if (binary) {
      if (active) active.total = Number(response.headers.get('content-length')) || 0;
      const reader = response.body?.getReader();
      if (files && active && name && reader) {
        const progress = active;
        const stream = reader;
        async function* chunks() {
          while (true) {
            const { done, value } = await stream.read();
            if (done) return;
            progress.received += value.byteLength;
            yield value;
          }
        }
        try { return await files.write(name, chunks(), active.abort.signal); }
        finally { await reader.cancel().catch(() => {}); }
      }
      const parts: Uint8Array[] = [];
      let size = 0;
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (active) active.received = size;
        if (size > 64 * 1024 * 1024) { await reader.cancel(); throw Error('Download exceeds the 64 MiB preview limit.'); }
        parts.push(value);
      }
      const result = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) { result.set(part, offset); offset += part.length; }
      return result;
    }
    if (response.status === 204) return null;
    return response.json();
  }
  // The host dispatches named operations. The renderer cannot supply a URL or HTTP method.
  type Call = { [K in Operation]: [K, Arguments<K>] }[Operation];
  async function request(...[op, args]: Call) {
    switch (op) {
      case 'storage': return fetchBroker('/api/storage');
      case 'storageScan': return args === null ? fetchBroker('/api/storage/scans', 'POST') :
        fetchBroker('/api/storage/scans/' + encode(args) + '?waitMs=10000');
      case 'storageItems': {
        const { inventoryId, category, cursor, failedJob } = args;
        const query = new URLSearchParams({ inventoryId, category, limit: '200' });
        if (cursor) query.set('cursor', cursor);
        if (failedJob) query.set('failedJob', failedJob);
        return fetchBroker('/api/storage/items?' + query);
      }
      case 'storagePlan': return fetchBroker('/api/storage/cleanup-plans', 'POST', {
        inventoryId: args.inventoryId, mode: args.filter.category === 'staging' ? 'cache' : 'stored-files',
        filter: args.filter, selectAll: true,
      });
      case 'cleanup': return fetchBroker('/api/storage/cleanup-jobs', 'POST', {
        planId: args.planId, idempotencyKey: args.idempotencyKey,
      });
      case 'cleanupJob': return fetchBroker('/api/storage/cleanup-jobs/' + encode(args) + '?waitMs=10000');
      case 'cancelCleanup': return fetchBroker('/api/storage/cleanup-jobs/' + encode(args) + '/cancel', 'POST');
      case 'health': return fetchBroker('/api/broker/health');
      case 'version': return fetchBroker('/api/health');
      case 'restartAll': return fetchBroker('/api/broker/restart-all', 'POST', { confirmRestart: true });
      case 'browsing': return fetchBroker('/api/broker/features/workspace-browsing', 'POST',
        { enabled: args, ...(args && { confirmRemoteFileAccess: true }) });
      case 'peers': return fetchBroker('/api/transport/peers');
      case 'revoke': return fetchBroker('/api/transport/peers/' + encode(args), 'DELETE');
      case 'offer': return fetchBroker('/api/transport/pairings', 'POST', { clientLabel: args.clientLabel, brokerUrl: origin });
      case 'roster': {
        const query: RosterQuery = typeof args === 'boolean' ? { window: '7d', refresh: args } : args;
        const path = '/api/sessions?contractRevision=' + revision +
          (query.window === 'all' ? '&window=all' : '&window=7d') + (query.refresh ? '&refresh=1' : '');
        return fetchBroker(path, 'GET', undefined, { roster: query });
      }
      case 'agents': { const rows = await fetchBroker('/api/agents?contractRevision=' + revision); return Array.isArray(rows) ? { agents: rows } : rows; }
      case 'models': case 'modes': return fetchBroker('/api/agents/' + encode(args) + '/' + op);
      case 'create': return fetchBroker('/api/sessions/' + encode(args.tool), 'POST', args.options);
      case 'rename': return fetchBroker(pathOf(args) + '/rename', 'PATCH', { title: args.title });
      case 'fork': case 'clone': return fetchBroker(pathOf(args) + '/' + op, 'POST', {});
      case 'prepareExport': return fetchBroker(pathOf(args) + '/export/preflight', 'POST', {});
      case 'exportTranscript': return fetchBroker(pathOf(args) + '/export', 'POST', { nonce: args.nonce });
      case 'visibility': return fetchBroker(pathOf(args) + '/visibility', 'PATCH', { hidden: args.hidden });
      case 'folders': return fetchBroker('/api/folders?path=' + encodeURIComponent(args));
      case 'pins': return fetchBroker('/api/pins');
      case 'savePins': return fetchBroker('/api/pins', 'PUT', args);
      case 'files': return fetchBroker(pathOf(args) + '/fs?path=' + encodeURIComponent(args.path));
      case 'read': return fetchBroker(pathOf(args) + '/fs/read?path=' + encodeURIComponent(args.path) + '&maxBytes=8388608');
      case 'readWhole': return fetchBroker(pathOf(args) + '/fs/download?path=' + encodeURIComponent(args.path), 'GET', undefined, { binary: true });
      case 'download': {
        const path = pathOf(args) + '/fs/download?path=' + encodeURIComponent(args.path);
        const id = args.transfer ?? newId();
        if (downloads.has(id)) throw Error('Already downloading.');
        downloads.set(id, { abort: new AbortController(), received: 0, total: 0 });
        try { return await fetchBroker(path, 'GET', undefined, { binary: true, transfer: id, name: args.path }); }
        finally { downloads.delete(id); }
      }
      case 'revealDownload': return files?.reveal(args);
      case 'cancelDownload': return downloads.get(args)?.abort.abort();
      case 'downloadProgress': {
        const value = downloads.get(args);
        return value && { received: value.received, total: value.total };
      }
      case 'findFiles': return fetchBroker(pathOf(args) + '/fs/search?query=' + encodeURIComponent(args.query) +
        (args.partial ? '&partial=1' : ''));
      case 'artifact': {
        const url = new URL(args.url, origin);
        const prefix = pathOf(args) + '/artifact/';
        const key = url.pathname.slice(prefix.length);
        if (url.origin !== origin || !url.pathname.startsWith(prefix) || !key || key.includes('/') ||
            url.username || url.password || !url.searchParams.has('sig')) throw Error('Invalid attachment reference.');
        return fetchBroker(url.pathname + url.search, 'GET', undefined, { binary: true });
      }
      case 'upload': return fetchBroker(pathOf(args) + '/uploads', 'POST',
        { name: args.name, size: args.size, mimeType: args.mimeType });
      case 'chunk': {
        const target = await endpoint();
        return withDeadline(target, 20000, async signal => {
          const response = await target.fetch(pathOf(args) + '/uploads/' + encode(args.uploadId), {
            method: 'PATCH', credentials: 'omit', redirect: 'error', body: new Uint8Array(args.chunk),
            headers: { ...headers, 'x-cosyncing-upload-offset': String(args.offset) }, signal,
          });
          if (!response.ok) throw Error('Upload failed (' + response.status + ').');
          return response.json();
        });
      }
      case 'complete': return fetchBroker(pathOf(args) + '/uploads/' + encode(args.uploadId) + '/complete', 'POST', {});
      case 'uploadStatus': return fetchBroker(pathOf(args) + '/uploads/' + encode(args.uploadId));
      case 'discard': return fetchBroker(pathOf(args) + '/uploads/' + encode(args.uploadId), 'DELETE');
      case 'attention': return fetchBroker('/api/attention-events?clientId=' + encode(args.clientId) +
        (args.after === undefined ? '' : '&after=' + encodeURIComponent(String(args.after))));
      case 'event': return fetchBroker('/api/attention-events/' + encode(args.id) + (args.dismiss ? '/dismiss' : '/ack'),
        'POST', { clientId: args.clientId, revision: args.revision });
      case 'clearEvents': return fetchBroker('/api/attention-events/dismiss-batch', 'POST', args);
      case 'schedules': return fetchBroker('/api/schedules');
      case 'schedule': return fetchBroker('/api/schedules', 'POST', args);
      case 'editSchedule': return fetchBroker('/api/schedules/' + encode(args.id), 'PATCH', args.changes);
      case 'scheduleAction': return args.action === 'cancel'
        ? fetchBroker('/api/schedules/' + encode(args.id), 'DELETE')
        : fetchBroker('/api/schedules/' + encode(args.id) + '/actions', 'POST', { action: args.action, expectedRevision: args.expectedRevision });
      case 'usage': return fetchBroker('/api/tokdash/report?from=' + encode(args.from) + '&to=' + encode(args.to));
      case 'quota': return fetchBroker('/api/tokdash/quota');
      case 'warnings': return args === null ? fetchBroker('/api/tokdash/quota-preference') :
        fetchBroker('/api/tokdash/quota-preference', 'POST', { enabled: args });
      case 'runtimes': return fetchBroker('/api/agent-runtime-updates' + (args === 'fresh' ? '?fresh=1' : ''));
      case 'restart': return fetchBroker('/api/agent-runtime-updates/' + encode(args) + '/restart', 'POST', { confirmRestart: true });
      case 'policy': return args === null ? fetchBroker('/api/agent-runtime-update-policy') :
        fetchBroker('/api/agent-runtime-update-policy', 'POST', { codexUpdatePolicy: args });
      case 'updates': return fetchBroker('/api/broker/updates' + (args ? '?refresh=1' : ''));
      case 'checkUpdates': return fetchBroker('/api/broker/updates/check');
      case 'updateHistory': return fetchBroker('/api/broker/updates/history');
      case 'updatePlan': return fetchBroker('/api/broker/updates/plans', 'POST', {
        releaseId: args.releaseId, expected: args.expected, acknowledgements: args.acknowledgements ?? [],
        components: ['broker'], clientContract: { revision: BROKER_CONTRACT_REVISION,
          minimumPeerRevision: CLIENT_MINIMUM_BROKER_CONTRACT_REVISION, surfaceHash: BROKER_CONTRACT_SURFACE_HASH },
      });
      case 'prepareUpdate': return fetchBroker('/api/broker/updates/jobs', 'POST', args);
      case 'applyUpdate': return fetchBroker('/api/broker/updates/jobs/' + encode(args.id) + '/apply', 'POST', { idempotencyKey: args.idempotencyKey });
      case 'cancelUpdate': return fetchBroker('/api/broker/updates/jobs/' + encode(args) + '/cancel', 'POST', {});
      case 'updateJob': return fetchBroker('/api/broker/updates/jobs/' + encode(args));
      default: throw Error('Unknown operation');
    }
  }
  return {
    request: request as Api,
    waitForDeltas(after) {
      if (!Number.isSafeInteger(after) || after < 0) throw Error('Invalid roster revision.');
      const controller = new AbortController();
      const path = '/api/session-roster-deltas?contractRevision=' + revision + '&window=7d&waitMs=25000&after=' + after;
      const result = fetchBroker(path, 'GET', undefined, { wait: controller.signal });
      return { result, cancel: () => controller.abort() };
    },
    attach(ref, options, receive) {
      const path = pathOf(ref) + '/stream';
      let socket: WebSocket | undefined;
      let stopped = false;
      let retired: AbortSignal | undefined;
      let connecting: ReturnType<typeof setTimeout> | undefined;
      function close() {
        stopped = true;
        clearTimeout(connecting);
        retired?.removeEventListener('abort', disconnect);
        socket?.close();
      }
      function disconnect() {
        if (stopped) return;
        close();
        receive({ kind: 'disconnected' });
      }
      async function open() {
        const params: Record<string, string> = {
          clientVersion: 'workspace', contractRevision: revision, initialHistory: '100', artifactMode: 'reference',
          minimumBrokerRevision: String(CLIENT_MINIMUM_BROKER_CONTRACT_REVISION),
          contractSurfaceHash: BROKER_CONTRACT_SURFACE_HASH,
        };
        if (options.mode) params.mode = options.mode;
        if (options.since) params.since = options.since;
        if (options.historyOnly) params.readOnly = '1';
        if (options.reason) params.reason = options.reason;
        if (options.owner) {
          params.ownerEpoch = options.owner.epoch;
          params.ownerSeq = String(options.owner.seq);
        }
        const selected = await endpoint();
        if (stopped) return;
        let query = new URLSearchParams(params);
        if (profile.token) {
          const ticket = await fetchBroker('/api/ws-auth-tickets', 'POST',
            { tool: ref.tool, sessionId: ref.id, params }, { selected });
          if (!ticket?.wsAuthTicket) throw Error('Server refused the connection.');
          query = new URLSearchParams({ wsAuthTicket: ticket.wsAuthTicket });
        }
        if (stopped) return;
        const ws = selected.socket(path + '?' + query);
        socket = ws;
        retired = selected.retired;
        retired?.addEventListener('abort', disconnect, { once: true });
        connecting = setTimeout(() => { void selected.unreachable?.(); disconnect(); }, 10000);
        ws.onclose = () => {
          if (!stopped) { selected.disconnected?.(); disconnect(); }
        };
        ws.onmessage = ({ data }) => {
          if (stopped) return;
          clearTimeout(connecting);
          let frame: Frame;
          try {
            frame = JSON.parse(data);
            if (!frame || !(BROKER_WIRE_FRAME_KINDS as readonly string[]).includes(frame.kind)) return;
            if ((frame.kind === 'history' || frame.kind === 'history-page') && !Array.isArray(frame.messages)) throw Error();
            if (frame.kind === 'session' && (frame.info?.id !== ref.id || frame.info.tool !== ref.tool)) throw Error();
          } catch {
            close();
            receive({ kind: 'disconnected', reason: 'Invalid server event.' });
            return;
          }
          receive(frame);
          if (frame.kind === 'history' && frame.attachTicket && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ kind: 'ack', attachTicket: frame.attachTicket, clientMessageId: newId() }));
          }
        };
      }
      void open().catch(error => {
        if (!stopped) receive({ kind: 'disconnected', reason: error instanceof Error && /^Server /.test(error.message) ?
          error.message : 'Could not open session.' });
      });
      return {
        close,
        send(frame) {
          if (!socket || stopped || socket.readyState !== WebSocket.OPEN) throw Error('Session is offline.');
          if (!BROKER_CLIENT_MESSAGE_KINDS.includes(frame.kind)) throw Error('Unknown action.');
          socket.send(JSON.stringify(frame));
        },
      };
    },
  };
}
