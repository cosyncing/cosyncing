import { compareSemanticVersions, ControlRefusedError, SessionCreateTemporarilyUnavailableError, SessionNotFoundError, TranscriptExportTooLargeError, type AgentOption, type ModelOption, type PromptInput, type SessionDiscoveryOptions, type SessionInfo, type Unsubscribe } from '@cosyncing/adapter-api';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BindingResolver, V2Binding } from '../binding.ts';
import { boundedLineage } from '../lineage.ts';
import { attachedV2TuiSessions, v2TuiPresenceSupported, TUI_PRESENCE_WATCH_MS } from '../tui-presence.ts';
import { OpenCodeV2Connection, retryDetail } from './connection.ts';
import { JOB_EVENT_MINIMUM_VERSION, JOB_LIST_MINIMUM_VERSION } from './jobs.ts';
import { arrayData, compactAttachments, finite, formCard, isSession, modelsFrom, nativeId, newNativeId, object, OPENCODE_ARCHIVED_REASON, permissionCard, sessionInfo, type Native } from './mapping.ts';
import { MAX_MESSAGE_RESPONSE_BYTES, MESSAGE_READ_BUDGET_MS, V2Error, V2ResponseTooLargeError, V2Transport, type V2Event } from './transport.ts';

export interface LegacySession { id: string; title?: string; directory?: string; time?: { created?: number; updated?: number }; model?: { providerID?: string; id?: string; modelID?: string }; }
export interface V2BackendOptions {
  sseIdleMs: number;
  sseReconnectMs: number;
  legacySessions: (options?: SessionDiscoveryOptions) => LegacySession[];
}

/** How long an empty agent list waits for its location to finish loading plugins. Before 2.2.7
 *  OpenCode itself waited up to 5 s for them. */
const AGENT_LIST_SETTLE_MS = 5_000;

/** Whether an `agent.updated` from location `from` speaks for a read of `directory`: an event or a
 *  read without a location speaks for every location. */
const agentUpdateFor = (directory: string | undefined, from: string) => directory === undefined || from === '' || from === directory;

const ARCHIVED_LIMIT = 4096;
const LINEAGE_LIMIT = 4096;

/** One event subscription and activity projection for the complete shared service. */
export class OpenCodeV2Backend {
  binding?: V2Binding;
  transport?: V2Transport;
  readonly sessions = new Map<string, Native>();
  readonly active = new Set<string>();
  /** sessionId → why OpenCode is waiting to call the model provider again. */
  readonly retries = new Map<string, string>();
  readonly permissions = new Map<string, Native[]>();
  readonly forms = new Map<string, Native[]>();
  readonly clientKeys = new Map<string, string>();
  readonly connections = new Set<OpenCodeV2Connection>();
  /** Parent links learned from `session.created` before the session itself was read. Bounded. */
  private readonly lineage = new Map<string, string>();
  /** Sessions being read once because a request arrived from them before they were known. */
  private readonly lookups = new Set<string>();
  readonly watchers = new Set<(info: SessionInfo) => void>();
  private readonly importWatchers = new Map<string, Set<() => void>>();
  private readonly revisions = new Map<string, number>();
  private readonly pendingRevisions = new Map<string, number>();
  private readonly sequences = new Map<string, number>();
  private streamAbort?: AbortController;
  private streamReady?: Promise<void>;
  private streamEpoch = 0;
  private revision = 0;
  private demandUntil = 0;
  private attaching = 0;
  private leaseTimer?: ReturnType<typeof setTimeout>;
  private presenceTimer?: ReturnType<typeof setInterval>;
  private presence = new Set<string>();
  unknownEvents = 0;
  unknownMessages = 0;
  /** `agent.updated` events seen per location directory ('' for an event that names none), and readers
   *  waiting for their location's next one (see {@link listAgents}). */
  private readonly agentUpdates = new Map<string, number>();
  private readonly agentWaiters = new Set<(directory: string) => void>();
  /** Sessions OpenCode reports archived. The roster list already leaves them out; this keeps a
   *  watcher snapshot from putting one back and keeps an open connection to one read-only. */
  readonly archived = new Set<string>();
  /** Changes with every archive event, so a read started before one cannot overrule it. */
  private archiveRevision = 0;

  constructor(readonly resolver: BindingResolver, private readonly options: V2BackendOptions) {}

  /** Whether the bound service lists background jobs, and whether it also reports their changes. */
  jobSupport(): { list: boolean; events: boolean } {
    const version = this.binding?.version;
    const atLeast = (minimum: string) => !!version && (compareSemanticVersions(version, minimum) ?? -1) >= 0;
    return { list: atLeast(JOB_LIST_MINIMUM_VERSION), events: atLeast(JOB_EVENT_MINIMUM_VERSION) };
  }

  /** One session's background jobs, or undefined when this service has no job list. */
  async jobs(id: string, signal?: AbortSignal): Promise<unknown[] | undefined> {
    if (!this.jobSupport().list || !this.transport) return undefined;
    return arrayData(await this.transport.json(`/api/experimental/job?sessionID=${encodeURIComponent(id)}`, { signal }));
  }

  private markArchived(id: string, archived: boolean): boolean {
    const was = this.archived.has(id);
    if (archived) {
      this.archived.delete(id);
      this.archived.add(id);
      while (this.archived.size > ARCHIVED_LIMIT) this.archived.delete(this.archived.values().next().value!);
    } else this.archived.delete(id);
    return was !== archived;
  }

  useBinding(binding: V2Binding): void {
    if (this.binding?.identity === binding.identity && this.binding.auth === binding.auth) return;
    const hadBinding = !!this.binding;
    this.streamAbort?.abort();
    this.streamEpoch++;
    this.binding = binding;
    this.transport = new V2Transport(binding.baseUrl, binding.auth);
    this.watchPresence();
    this.streamReady = undefined;
    this.sequences.clear();
    this.retries.clear();
    if (hadBinding) for (const connection of this.connections) connection.onGap(true);
  }

  status(id: string): SessionInfo['status'] {
    // A direct subagent's open request waits on the parent: OpenCode 2 asks it in the child's own
    // session (captured on 2.4.2 and 2.5.1) while the parent sits idle with its subagent running.
    if (this.hasPending(id) || this.childrenOf(id).some((child) => this.hasPending(child))) return 'needs-input';
    return this.active.has(id) ? 'working' : 'idle';
  }

  private hasPending(id: string): boolean {
    return !!(this.permissions.get(id)?.length || this.forms.get(id)?.length);
  }

  /** The session that started `id` as its subagent, as the service reported it. */
  parentOf(id: string): string | undefined {
    const parent = this.sessions.get(id)?.parentID ?? this.lineage.get(id);
    return nativeId(parent, 'ses') ? parent : undefined;
  }

  /** The sessions `id` started as subagents that this backend knows of. */
  childrenOf(id: string): string[] {
    const children = new Set<string>();
    for (const [child, value] of this.sessions) if (value.parentID === id) children.add(child);
    for (const [child, parent] of this.lineage) if (parent === id) children.add(child);
    return [...children];
  }

  /** Learn a parent link without a session read: `session.created` names it before any list does. */
  private noteLineage(id: string, parentID: unknown): void {
    if (!nativeId(parentID, 'ses') || parentID === id) return;
    this.lineage.delete(id);
    this.lineage.set(id, parentID);
    while (this.lineage.size > LINEAGE_LIMIT) this.lineage.delete(this.lineage.keys().next().value!);
  }

  /**
   * A session's open requests changed: tell its own connections, and its parent's, which show a
   * direct child's requests as their own. A request from a session not yet known is looked up once,
   * so a child created while no list ran still reaches its parent.
   */
  private pendingChangedFor(id: string): void {
    for (const connection of this.connections) if (connection.info.id === id) connection.syncPending();
    const parent = this.parentOf(id);
    if (parent) {
      this.changed(parent);
      for (const connection of this.connections) if (connection.info.id === parent) connection.syncPending();
    } else if (!this.sessions.has(id) && this.hasPending(id) && !this.lookups.has(id)) {
      this.lookups.add(id);
      void this.getSession(id).then((native) => {
        if (nativeId(native.parentID, 'ses')) this.pendingChangedFor(id);
      }).catch(() => {}).finally(() => this.lookups.delete(id));
    }
  }

  anyBusy(): boolean { return this.active.size > 0 || [...this.permissions.values(), ...this.forms.values()].some((list) => list.length > 0); }
  watch(listener: (info: SessionInfo) => void): Unsubscribe {
    this.watchers.add(listener);
    this.watchPresence();
    return () => { this.watchers.delete(listener); if (!this.watchers.size) { clearInterval(this.presenceTimer); this.presenceTimer = undefined; } };
  }

  private watchPresence(): void {
    if (this.presenceTimer || !this.watchers.size || !this.binding || !v2TuiPresenceSupported(this.binding.baseUrl)) return;
    this.presenceTimer = setInterval(() => {
      if (!this.binding) return;
      const next = attachedV2TuiSessions(this.binding.baseUrl);
      const changed = [...new Set([...this.presence, ...next])].filter((id) => this.presence.has(id) !== next.has(id));
      this.presence = next;
      for (const id of changed) this.changed(id);
    }, TUI_PRESENCE_WATCH_MS);
    this.presenceTimer.unref?.();
  }

  watchImport(id: string, listener: () => void): Unsubscribe {
    const listeners = this.importWatchers.get(id) ?? new Set<() => void>();
    listeners.add(listener); this.importWatchers.set(id, listeners);
    return () => { listeners.delete(listener); if (!listeners.size) this.importWatchers.delete(id); };
  }

  info(value: Native): SessionInfo {
    const info = sessionInfo(value, this.status(value.id));
    if (this.archived.has(info.id) && !value.parentID) info.control = { ...info.control!, drive: { supported: false, state: 'observing', reason: OPENCODE_ARCHIVED_REASON } };
    const binding = this.binding;
    if (!binding) return info;
    const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
    const canJoin = binding.source === 'registration' || !binding.auth;
    const supported = v2TuiPresenceSupported(binding.baseUrl);
    const active = supported && attachedV2TuiSessions(binding.baseUrl).has(info.id);
    const hint = canJoin ? { label: 'Sync with your terminal (optional)',
      command: `opencode${binding.source === 'explicit' ? ` --server ${quote(binding.baseUrl)}` : ''}${info.cwd ? ` ${quote(info.cwd)}` : ''} -s ${quote(info.id)}`,
      note: 'Run this on the host machine to open the same session in your OpenCode terminal.' } : undefined;
    return { ...info, terminalSyncHint: hint, control: { ...info.control!, terminalSync: {
      supported: !!hint || supported, syncAvailable: !!hint, active,
      ...(active ? { presence: 'shared' as const, label: 'Synced with OpenCode terminal' } : {}),
      ...(hint && !active ? { action: 'join' as const, ...hint } : {}),
    } } };
  }

  private changed(id: string): void {
    this.revisions.set(id, ++this.revision);
    const native = this.sessions.get(id);
    // An archived session has left OpenCode's list; a snapshot would put its row back.
    if (native && !this.archived.has(id)) for (const listener of this.watchers) listener(this.info(native));
    for (const connection of this.connections) if (connection.info.id === id) connection.updateInfo(native);
  }

  async ensureStarted(): Promise<void> {
    this.demandUntil = Date.now() + this.options.sseIdleMs;
    this.scheduleLease();
    if (!this.transport) throw new V2Error('unavailable');
    if (!this.streamReady) {
      const abort = new AbortController();
      this.streamAbort = abort;
      const epoch = this.streamEpoch;
      let opened!: () => void;
      this.streamReady = new Promise<void>((resolve) => { opened = resolve; });
      void this.stream(epoch, abort.signal, opened);
    }
    await Promise.race([this.streamReady, new Promise<never>((_, reject) => {
      const timeout = setTimeout(() => reject(new V2Error('unavailable')), 4000);
      timeout.unref?.();
      this.streamReady?.finally(() => clearTimeout(timeout)).catch(() => {});
    })]);
  }

  releaseConnection(connection: OpenCodeV2Connection): void {
    this.connections.delete(connection);
    this.scheduleLease();
  }

  private scheduleLease(): void {
    clearTimeout(this.leaseTimer);
    if (this.connections.size || this.attaching) return;
    this.leaseTimer = setTimeout(() => {
      if (this.connections.size || this.attaching) return;
      if (Date.now() < this.demandUntil) { this.scheduleLease(); return; }
      this.streamEpoch++;
      this.streamAbort?.abort();
      this.streamReady = undefined;
      this.sequences.clear();
      this.retries.clear();
    }, Math.max(0, this.demandUntil - Date.now()));
    this.leaseTimer.unref?.();
  }

  private async stream(epoch: number, signal: AbortSignal, opened: () => void): Promise<void> {
    let first = true;
    let failedAt: number | undefined;
    let backoffs = 0;
    while (!signal.aborted && epoch === this.streamEpoch) {
      try {
        if (!first) {
          const next = await this.resolver.resolve(true);
          if (next.generation !== 2) throw new V2Error('unavailable');
          if (next.identity !== this.binding?.identity || next.auth !== this.binding.auth) {
            this.useBinding(next);
            void this.ensureStarted().catch(() => {});
            return;
          }
        }
        const transport = this.transport!;
        for await (const event of transport.events(signal, () => {
          if (epoch !== this.streamEpoch) return;
          failedAt = undefined;
          backoffs = 0;
          opened();
          const reconnecting = [...this.connections];
          if (!first || reconnecting.length > 0) {
            void this.reconcile().then(async () => {
              if (epoch !== this.streamEpoch) return;
              await Promise.all(reconnecting.map((connection) => connection.resnapshot()));
            }).catch(() => {});
          }
        }, this.options.sseIdleMs, () => {
          if (epoch !== this.streamEpoch) return;
          this.sequences.clear();
          this.recoverGap();
        })) {
          if (epoch !== this.streamEpoch) return;
          this.event(event);
        }
      } catch {
        // A missing stream is never a terminal execution or authoritative idle.
      }
      if (signal.aborted || epoch !== this.streamEpoch) return;
      first = false;
      this.resolver.invalidate();
      this.retries.clear();
      for (const connection of this.connections) connection.onGap(false);
      const now = Date.now();
      failedAt ??= now;
      const delay = now - failedAt < this.options.sseReconnectMs
        ? Math.min(500, Math.max(50, this.options.sseReconnectMs))
        : Math.min(60_000, 2_000 * 2 ** Math.min(backoffs++, 5));
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, delay);
        timer.unref?.();
        signal.addEventListener('abort', done, { once: true });
        if (signal.aborted) done();
      });
    }
  }

  private recoverGap(): void {
    this.retries.clear();
    for (const connection of this.connections) connection.onGap(false);
    void this.reconcile().then(() => Promise.all([...this.connections].map((connection) => connection.resnapshot()))).catch(() => {});
  }

  private event(event: V2Event): void {
    const data = event.data;
    const id = data.sessionID ?? data.form?.sessionID ?? data.session?.id;
    if (event.durable && nativeId(event.durable.aggregateID, 'ses') && Number.isSafeInteger(event.durable.seq)) {
      const before = this.sequences.get(event.durable.aggregateID);
      if (before !== undefined && event.durable.seq <= before) return;
      this.sequences.set(event.durable.aggregateID, event.durable.seq);
      if (before !== undefined && event.durable.seq !== before + 1) {
        this.recoverGap();
      }
    }
    if (nativeId(id, 'ses')) {
      if (event.type === 'session.created') {
        this.noteLineage(id, data.parentID ?? data.session?.parentID);
        for (const listener of this.importWatchers.get(id) ?? []) listener();
      }
      let changed = false;
      let pendingChanged = false;
      if (/^session\.(?:deleted$|(?:execution|step|text|reasoning|tool|compaction)\.)/u.test(event.type)) this.retries.delete(id);
      if (event.type === 'session.execution.started') { changed = !this.active.has(id); this.active.add(id); }
      else if (['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted'].includes(event.type)) changed = this.active.delete(id);
      else if (event.type === 'permission.asked') {
        try { permissionCard(data); } catch { return; }
        this.permissions.set(id, [...(this.permissions.get(id) ?? []).filter((item) => item.id !== data.id), data]);
        pendingChanged = true;
      } else if (event.type === 'permission.replied') {
        this.permissions.set(id, (this.permissions.get(id) ?? []).filter((item) => item.id !== data.requestID));
        pendingChanged = true;
      } else if (event.type === 'form.created') {
        try { formCard(data.form); } catch { return; }
        this.forms.set(id, [...(this.forms.get(id) ?? []).filter((item) => item.id !== data.form.id), data.form]);
        pendingChanged = true;
      } else if (event.type === 'form.replied' || event.type === 'form.cancelled') {
        this.forms.set(id, (this.forms.get(id) ?? []).filter((item) => item.id !== data.id));
        pendingChanged = true;
      } else if (event.type === 'session.status' && data.status?.type === 'retry') {
        changed = !this.active.has(id); this.active.add(id);
        this.retries.set(id, retryDetail(data.status));
      } else if (event.type === 'session.renamed' && (typeof data.title === 'string' || data.title === null)) {
        const before = this.sessions.get(id);
        if (before) {
          changed = before.title !== data.title;
          this.sessions.set(id, { ...before, title: data.title });
        }
      } else if (event.type === 'session.step.started') {
        const before = this.sessions.get(id);
        if (before) {
          const next = { ...before, ...(typeof data.agent === 'string' ? { agent: data.agent } : {}), ...(object(data.model) && typeof data.model.providerID === 'string' && typeof data.model.id === 'string' ? { model: data.model } : {}) };
          changed = JSON.stringify(next) !== JSON.stringify(before);
          this.sessions.set(id, next);
        }
      } else if (event.type === 'session.archived' || event.type === 'session.unarchived') {
        // As captured (2.3.2, 2.4.2): one durable event naming only the session, with no session
        // update. Archiving stamps `time.archived` and `time.updated`; restoring removes the stamp.
        const archived = event.type === 'session.archived';
        this.archiveRevision++;
        changed = this.markArchived(id, archived);
        const before = this.sessions.get(id);
        const at = finite(event.created) ? event.created : Date.now();
        if (before) {
          const { archived: _archived, ...time } = before.time ?? {};
          this.sessions.set(id, { ...before, time: { ...time, updated: at, ...(archived ? { archived: at } : {}) } });
        } else if (!archived) {
          // Restored before this broker read it: read it so its row returns now.
          void this.getSession(id).then(() => this.changed(id)).catch(() => {});
        }
      }
      const session = data.session ?? (isSession(data) ? data : undefined);
      if (isSession(session)) {
        changed ||= JSON.stringify(this.sessions.get(id)) !== JSON.stringify(session);
        this.sessions.set(id, session);
      }
      if (pendingChanged) this.pendingRevisions.set(id, (this.pendingRevisions.get(id) ?? 0) + 1);
      if (changed || pendingChanged) this.changed(id);
      if (pendingChanged) {
        const parent = this.parentOf(id);
        if (parent) this.changed(parent);
        else if (!this.sessions.has(id)) this.pendingChangedFor(id);
      }
    }
    if (event.type === 'agent.updated') {
      const directory = typeof event.location?.directory === 'string' ? event.location.directory : '';
      this.agentUpdates.set(directory, (this.agentUpdates.get(directory) ?? 0) + 1);
      for (const wake of [...this.agentWaiters]) wake(directory);
    }
    if (!['server.connected', 'server.heartbeat', 'agent.updated', 'session.created', 'session.updated', 'session.renamed', 'session.forked', 'session.deleted', 'session.status', 'session.execution.started', 'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted', 'session.inbox.enqueued', 'session.inbox.delivered', 'session.text.started', 'session.text.delta', 'session.text.ended', 'session.reasoning.started', 'session.reasoning.delta', 'session.reasoning.ended', 'session.step.started', 'session.step.first-token', 'session.step.streamed', 'session.step.ended', 'session.step.failed', 'session.usage.updated', 'session.instructions.updated', 'session.revert.staged', 'session.revert.cleared', 'session.revert.committed', 'session.compaction.started', 'session.compaction.delta', 'session.compaction.ended', 'session.compaction.failed', 'session.tool.input.started', 'session.tool.input.ended', 'session.tool.progress', 'session.tool.called', 'session.tool.success', 'session.tool.failed', 'permission.asked', 'permission.replied', 'form.created', 'form.replied', 'form.cancelled', 'session.archived', 'session.unarchived', 'experimental.job.updated'].includes(event.type)) this.unknownEvents++;
    if (event.type === 'session.inbox.enqueued' && object(data.item?.payload)) {
      event = { ...event, data: { ...data, item: { ...data.item, payload: compactAttachments(data.item.payload) } } };
    }
    for (const connection of this.connections) connection.onEvent(event);
  }

  async reconcile(signal?: AbortSignal): Promise<void> {
    const revision = this.revision;
    const response = await this.transport!.json('/api/session/active', { signal });
    if (!object(response?.data) || !Object.entries(response.data).every(([id, state]) => nativeId(id, 'ses') && object(state) && typeof state.type === 'string')) throw new V2Error('invalid-response');
    const candidates = new Set([...Object.keys(response.data), ...[...this.permissions, ...this.forms].filter(([, values]) => values.length).map(([id]) => id)]);
    for (const id of new Set([...this.active, ...Object.keys(response.data)])) {
      if ((this.revisions.get(id) ?? 0) > revision) continue;
      const wasActive = this.active.has(id);
      if (response.data[id]) this.active.add(id); else this.active.delete(id);
      if (wasActive !== this.active.has(id)) this.changed(id);
    }
    await Promise.all([...candidates].map((id) => this.pending(id, signal)));
  }

  async pending(id: string, signal?: AbortSignal): Promise<void> {
    const revision = this.pendingRevisions.get(id) ?? 0;
    let p: Native[], f: Native[];
    try {
      const [permissions, forms] = await Promise.all([
        this.transport!.json(`/api/session/${encodeURIComponent(id)}/permission`, { signal }),
        this.transport!.json(`/api/session/${encodeURIComponent(id)}/form`, { signal }),
      ]);
      p = arrayData(permissions); f = arrayData(forms);
      for (const item of p) { permissionCard(item); if (item.sessionID !== id) throw new V2Error('invalid-response'); }
      for (const item of f) { formCard(item); if (item.sessionID !== id) throw new V2Error('invalid-response'); }
    } catch (error) {
      if (error instanceof V2Error && error.reason === 'invalid-response') return;
      throw error;
    }
    if ((this.pendingRevisions.get(id) ?? 0) !== revision) return;
    const changed = JSON.stringify(this.permissions.get(id) ?? []) !== JSON.stringify(p) || JSON.stringify(this.forms.get(id) ?? []) !== JSON.stringify(f);
    this.permissions.set(id, p); this.forms.set(id, f);
    if (changed) this.changed(id);
    this.pendingChangedFor(id);
  }

  async discover(options?: SessionDiscoveryOptions): Promise<SessionInfo[]> {
    await this.ensureStarted();
    await this.reconcile(options?.signal);
    const migration = await this.transport!.json('/api/experimental/migration/v1', { signal: options?.signal });
    if (!['required', 'running', 'completed', 'error'].includes(migration?.status)) throw new V2Error('invalid-response');
    const rows: SessionInfo[] = [];
    // Subagent rows wait for the whole listing: only then is it known which parents are listed.
    const subagents: SessionInfo[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let complete = false;
    const archiveRevision = this.archiveRevision;
    for (let page = 0; page < 50; page++) {
      const value = await this.transport!.json('/api/session?limit=100&archived=false' + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''), { signal: options?.signal });
      const data = arrayData(value);
      for (const item of data) {
        if (!isSession(item)) continue;
        const before = this.sessions.get(item.id);
        this.sessions.set(item.id, item);
        // Listed means restored, unless an archive event arrived while this list was read.
        if (archiveRevision === this.archiveRevision) this.markArchived(item.id, false);
        if (!before || before.time.updated !== item.time.updated) this.changed(item.id);
        for (const listener of this.importWatchers.get(item.id) ?? []) listener();
        const info = this.info(item);
        if (options?.updatedAfter !== undefined && info.status === 'idle' && (info.updatedAt ?? 0) < options.updatedAfter) continue;
        (info.parentThreadId ? subagents : rows).push(info);
      }
      options?.onPartialRows?.(rows);
      cursor = value.cursor?.next;
      if (!data.length || cursor === undefined) { complete = true; break; }
      if (typeof cursor !== 'string') throw new V2Error('invalid-response');
      if (cursors.has(cursor)) throw new V2Error('invalid-response');
      cursors.add(cursor);
    }
    if (!complete) throw new V2Error('unavailable');
    if (migration.status === 'required' || migration.status === 'running') {
      const present = new Set(rows.map((row) => row.id));
      for (const old of this.options.legacySessions(options)) if (!present.has(old.id) && nativeId(old.id, 'ses')) rows.push({
        id: old.id, tool: 'opencode', title: old.title || '', cwd: old.directory,
        createdAt: old.time?.created, updatedAt: old.time?.updated, status: 'idle', attachMode: 'observe',
        ...(typeof old.model?.providerID === 'string' && typeof (old.model.id ?? old.model.modelID) === 'string' ? { model: old.model.id ?? old.model.modelID, currentModel: { providerID: old.model.providerID, modelID: (old.model.id ?? old.model.modelID)! } } : {}),
        control: { drive: { supported: false, state: 'observing', reason: 'This session has not yet been imported by OpenCode.' }, terminalSync: { supported: false, syncAvailable: false, active: false } },
      });
    }
    return boundedLineage([...rows, ...subagents], {
      id: (row) => row.id,
      parent: (row) => row.parentThreadId,
      updated: (row) => row.updatedAt ?? row.createdAt ?? 0,
    });
  }

  async getSession(id: string): Promise<Native> {
    if (!nativeId(id, 'ses')) throw new SessionNotFoundError('Invalid OpenCode session ID.');
    try {
      const archiveRevision = this.archiveRevision;
      const response = await this.transport!.json(`/api/session/${encodeURIComponent(id)}`);
      if (!isSession(response?.data) || response.data.id !== id) throw new V2Error('invalid-response');
      this.sessions.set(id, response.data);
      if (archiveRevision === this.archiveRevision) this.markArchived(id, finite(response.data.time.archived));
      return response.data;
    } catch (error) {
      if (error instanceof V2Error && error.reason === 'not-found') throw new SessionNotFoundError('OpenCode does not list this session.');
      throw error;
    }
  }

  async history(id: string, signal?: AbortSignal, until?: { messageId?: string; startedAt?: number }): Promise<Native[]> {
    const pages: Native[][] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let limit = until ? 10 : 100;
    let windowRemaining = 0;
    let resumeLimit = limit;
    const deadline = Date.now() + MESSAGE_READ_BUDGET_MS;
    let bytes = 0;
    for (let page = 0; page < 500 && Date.now() < deadline;) {
      let value: any;
      try {
        value = await this.transport!.json(`/api/session/${encodeURIComponent(id)}/message?limit=${limit}` + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '&order=desc'), {
          signal, timeoutMs: Math.max(1, deadline - Date.now()),
          ...(windowRemaining ? { maxBytes: MAX_MESSAGE_RESPONSE_BYTES } : {}),
        });
      } catch (error) {
        if (!(error instanceof V2ResponseTooLargeError) || windowRemaining) throw error;
        // Cover the entire rejected window once at the single-message ceiling.
        // Growing between its rows would repeatedly rehydrate large attachments.
        windowRemaining = limit;
        resumeLimit = Math.min(100, limit * 2);
        limit = 1;
        continue;
      }
      const data = arrayData(value).map(compactAttachments);
      if (windowRemaining) {
        windowRemaining -= data.length;
        if (windowRemaining <= 0) { windowRemaining = 0; page++; limit = resumeLimit; }
      } else { page++; limit = Math.min(100, limit * 2); }
      bytes += Buffer.byteLength(JSON.stringify(data));
      if (bytes > 64 * 1024 * 1024) throw new V2Error('invalid-response');
      this.unknownMessages += data.filter((message) => !['user', 'synthetic', 'assistant', 'idle', 'compaction'].includes(message.type)).length;
      pages.push([...data].reverse());
      cursor = value.cursor?.next;
      const reachedRun = until && (until.messageId
        ? data.some((message) => message.id === until.messageId)
        : until.startedAt === undefined || data.some((message) => message.time?.created < until.startedAt!));
      if (!data.length || cursor === undefined || reachedRun) return pages.reverse().flat();
      if (typeof cursor !== 'string') throw new V2Error('invalid-response');
      if (cursors.has(cursor)) throw new V2Error('invalid-response');
      cursors.add(cursor);
    }
    throw new V2Error('unavailable');
  }

  async listModels(current?: SessionInfo['currentModel']): Promise<ModelOption[]> {
    const [models, providers] = await Promise.all([this.transport!.json('/api/model'), this.transport!.json('/api/provider')]);
    return modelsFrom(models, providers, current);
  }

  /**
   * The selectable agents of one session's location. From 2.2.7 a location that is still loading its
   * plugins answers with the agents loaded so far, and announces the rest with `agent.updated`;
   * 2.3.2 was captured answering with none at all right after a location first loaded. An empty
   * answer waits, bounded, for that location's event and reads once more; another location finishing
   * its own plugins (captured firing first) says nothing about this one.
   */
  async listAgents(directory?: string): Promise<AgentOption[]> {
    const location = directory || undefined;
    const path = '/api/agent' + (location ? `?location%5Bdirectory%5D=${encodeURIComponent(location)}` : '');
    const read = async () => arrayData(await this.transport!.json(path)).filter((agent) => typeof agent.id === 'string' && agent.hidden !== true && agent.mode !== 'subagent')
      .map((agent) => ({ name: agent.id, ...(typeof agent.description === 'string' ? { description: agent.description } : {}) }));
    const seen = this.agentUpdateCount(location);
    const agents = await read();
    if (agents.length) return agents;
    if (this.agentUpdateCount(location) === seen) await this.nextAgentUpdate(location, AGENT_LIST_SETTLE_MS);
    return read();
  }

  private agentUpdateCount(directory: string | undefined): number {
    let count = 0;
    for (const [from, seen] of this.agentUpdates) if (agentUpdateFor(directory, from)) count += seen;
    return count;
  }

  private nextAgentUpdate(directory: string | undefined, timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const wake = (from: string) => { if (agentUpdateFor(directory, from)) done(); };
      const done = () => { clearTimeout(timer); this.agentWaiters.delete(wake); resolve(); };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      this.agentWaiters.add(wake);
    });
  }

  async write(binding: V2Binding, path: string, body?: unknown, method = 'POST', limits: { maxBytes?: number; timeoutMs?: number } = {}): Promise<any> {
    const now = await this.resolver.resolve(true);
    if (now.generation !== 2 || now.identity !== binding.identity || now.auth !== binding.auth) {
      if (now.generation === 2) this.useBinding(now);
      throw new ControlRefusedError('The OpenCode service changed; reconnect before sending.', 'request-not-pending');
    }
    try { return await this.transport!.json(path, { method, body, ...limits }); }
    catch (error) { this.resolver.invalidate(); throw error; }
  }

  async rename(id: string, title: string | null): Promise<SessionInfo> {
    if (!nativeId(id, 'ses')) throw new SessionNotFoundError('Invalid OpenCode session.');
    await this.write(this.binding!, `/api/session/${encodeURIComponent(id)}`, { title: title?.trim().slice(0, 160) || null }, 'PATCH');
    return this.info(await this.getSession(id));
  }

  async fork(id: string, messageId?: string | null): Promise<SessionInfo> {
    if (!nativeId(id, 'ses')) throw new SessionNotFoundError('Invalid OpenCode session.');
    const response = await this.write(this.binding!, `/api/session/${encodeURIComponent(id)}/fork`, { ...(messageId?.trim() ? { before: messageId.trim() } : {}) });
    if (!isSession(response?.data)) throw new V2Error('invalid-response');
    this.sessions.set(response.data.id, response.data);
    return this.info(response.data);
  }

  async exportTranscript(id: string, options: { tempDir: string; maxBytes: number; timeoutMs: number }): Promise<{ path: string; format: 'json' }> {
    if (!nativeId(id, 'ses')) throw new SessionNotFoundError('Invalid OpenCode session.');
    let response: any;
    try { response = await this.write(this.binding!, `/api/experimental/session/${encodeURIComponent(id)}/export?sanitize=true`, undefined, 'GET', options); }
    catch (error) {
      if (error instanceof V2ResponseTooLargeError) throw new TranscriptExportTooLargeError('OpenCode export exceeded the size cap.', options.maxBytes);
      throw error;
    }
    if (!object(response?.data) || !isSession(response.data.info) || response.data.info.id !== id || !Array.isArray(response.data.messages)) throw new V2Error('invalid-response');
    const text = JSON.stringify(response.data);
    if (Buffer.byteLength(text) > options.maxBytes) throw new TranscriptExportTooLargeError('OpenCode export exceeded the size cap.', options.maxBytes);
    mkdirSync(options.tempDir, { recursive: true });
    const path = join(options.tempDir, 'export.json');
    writeFileSync(path, text, { mode: 0o600 });
    return { path, format: 'json' };
  }

  async create(options: { directory?: string; title?: string; model?: PromptInput['model'] }): Promise<SessionInfo> {
    const id = newNativeId('ses');
    try {
      const response = await this.write(this.binding!, '/api/session', { id, ...(options.directory ? { location: { directory: options.directory } } : {}), ...(options.title ? { title: options.title } : {}), ...(options.model ? { model: { providerID: options.model.providerID, id: options.model.modelID, ...(options.model.variant ? { variant: options.model.variant } : {}) } } : {}) });
      if (!isSession(response?.data) || response.data.id !== id) throw new V2Error('invalid-response', true);
      this.sessions.set(id, response.data);
      return this.info(response.data);
    } catch (error) {
      if (error instanceof V2Error && error.ambiguous) {
        try { return this.info(await this.getSession(id)); } catch { throw new Error('OpenCode session creation could not be confirmed. It was not retried.'); }
      }
      if (error instanceof V2Error && error.reason === 'v2-service-starting') throw new SessionCreateTemporarilyUnavailableError('OpenCode is starting; retry when its service is ready.', error.reason);
      throw error;
    }
  }

  async attach(id: string, observe = false): Promise<OpenCodeV2Connection> {
    this.attaching++;
    try {
      await this.ensureStarted();
      await this.reconcile();
      const native = await this.getSession(id);
      const connection = new OpenCodeV2Connection(this, this.info(native), this.binding!, observe || !!native.parentID);
      this.connections.add(connection);
      try { await connection.resnapshot(); return connection; }
      catch (error) { await connection.close(); throw error; }
    } finally { this.attaching--; this.scheduleLease(); }
  }
}
