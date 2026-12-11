/**
 * Exact-session file delivery for agents with no callable delivery tool of their own.
 *
 * A connection that starts (or configures) the agent process asks for a capability: a directory
 * `<session-cwd>/.cosyncing/session-outbox/<opaque>/` that only that process is told about, through
 * {@link SESSION_OUTBOX_ENV}. The agent copies a finished file in; one broker-wide dispatcher takes
 * it, stores it in the session-qualified artifact store through the hub wrapper that publishes
 * exactly that connection, and removes it from the directory.
 *
 * What makes this safe where the retired shared `<cwd>/.cosyncing/outbox` was not:
 *   - ownership is the capability, never the cwd: two sessions in one directory get two unrelated
 *     opaque names, and a file is accepted only while its capability is active for one connection
 *     object, which the hub must still be publishing;
 *   - nothing is accepted from a directory no connection owns, and a retired directory is removed,
 *     so a late write fails at the agent instead of waiting to surface in a later session;
 *   - a re-activated capability (a Codex thread that stayed loaded across an app reconnect) is
 *     purged first, so what was written between incarnations is discarded, not published;
 *   - one timer serves every capability, and only while one is active; every count, size, age and
 *     retry is bounded;
 *   - a file is accepted only after two identical observations (atomic rename recommended), and is
 *     read through a descriptor opened without following links, whose identity must match.
 * Capabilities live in this process only. A journal of the directories this broker created lets the
 * next start remove whatever a crash left behind.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { atomicWriteJsonOwnerOnly } from '../security/secure-files.ts';

/** The variable an agent process receives the capability directory in. */
export const SESSION_OUTBOX_ENV = 'COSYNCING_SESSION_OUTBOX';
/** `<session-cwd>/<this>/<opaque>/`. */
export const SESSION_OUTBOX_ROOT = join('.cosyncing', 'session-outbox');

/** One per-session capability. The directory never changes for the life of the capability. */
export interface SessionOutboxCapability {
  /** Absolute capability directory, the value the agent process receives. */
  readonly directory: string;
  /** Start accepting files for `owner`: the exact connection object the hub publishes. Coming back
   *  from inactive discards whatever was written meanwhile. False when the directory is unusable. */
  activate(owner: object): boolean;
  /** Stop accepting for `owner` and remove the directory. A no-op when another owner holds it. */
  deactivate(owner: object): void;
  /** Deactivate for good and forget the capability. */
  dispose(): void;
}

/** What an adapter is handed: the only way to obtain a capability. */
export interface SessionOutboxIssuer {
  issue(request: { tool: string; nativeSessionId: string; cwd: string }): SessionOutboxCapability | undefined;
}

export type SessionOutboxDeliveryResult = 'delivered' | 'refused' | 'unowned';

export interface SessionOutboxOptions {
  /** Store one accepted file through the wrapper publishing exactly `owner`. */
  deliver: (owner: object, file: { name: string; bytes: Buffer }) => Promise<SessionOutboxDeliveryResult>;
  /**
   * Whether `owner` can take a file right now. A capability whose owner cannot is not read on that
   * pass, so its files wait unread rather than being read again on every pass (a mod-synced
   * terminal with no app seat open). Absent: always.
   */
  ready?: (owner: object) => boolean;
  /** Where this broker records the directories it created, for cleanup after a crash. */
  journalPath?: string;
  intervalMs?: number;
  maxFileBytes?: number;
  warn?: (message: string) => void;
}

const HARD_MAX_FILE_BYTES = 64 * 1024 * 1024;
const DEFAULT_INTERVAL_MS = 400;
/** Issued (remembered) capabilities, active or not. */
const MAX_CAPABILITIES = 256;
/** Capabilities a sweep visits at once: the watcher bound. */
const MAX_ACTIVE = 64;
/** Directory entries one sweep looks at per capability. */
const MAX_ENTRIES_PER_SWEEP = 32;
/** A dot-named file is a write in progress; one this old was abandoned. */
const PARTIAL_MAX_AGE_MS = 10 * 60 * 1000;
const MAX_DELIVERY_ATTEMPTS = 3;
const TOKEN = /^[A-Za-z0-9_-]{32}$/;

interface Observation {
  identity: string;
  attempts: number;
}

interface CapabilityState {
  readonly token: string;
  readonly directory: string;
  readonly tool: string;
  readonly nativeSessionId: string;
  owner?: object;
  /** Whether a previous activation ended, so the next one must discard what is left. */
  wasDeactivated: boolean;
  disposed: boolean;
  readonly observed: Map<string, Observation>;
}

function envBytes(raw: string | undefined): number | undefined {
  const value = raw == null || raw.trim() === '' ? Number.NaN : Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Remove one entry without following a link: a directory goes with its contents, anything else alone. */
function removeEntry(path: string): void {
  try {
    const stat = lstatSync(path);
    if (stat.isDirectory()) rmSync(path, { recursive: true, force: true });
    else unlinkSync(path);
  } catch {
    /* already gone */
  }
}

/** A directory this broker owns, created if absent. Refuses a link or a non-directory in its place. */
function ownedDirectory(path: string): boolean {
  let stat: Stats | undefined;
  try {
    stat = lstatSync(path);
  } catch {
    stat = undefined;
  }
  if (!stat) {
    try {
      mkdirSync(path, { mode: 0o700 });
      return true;
    } catch {
      return false;
    }
  }
  return stat.isDirectory() && !stat.isSymbolicLink();
}

/** Read a regular file through a descriptor that refuses links, only if it is still `seen`. */
function readStable(path: string, seen: Stats, maxBytes: number): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.ino !== seen.ino || stat.dev !== seen.dev || stat.size !== seen.size || stat.size > maxBytes) {
      return undefined;
    }
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read <= 0) return undefined;
      offset += read;
    }
    return bytes;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* closed */
      }
    }
  }
}

export class SessionOutboxDispatcher implements SessionOutboxIssuer {
  private readonly capabilities = new Map<string, CapabilityState>();
  private readonly intervalMs: number;
  private readonly maxFileBytes: number;
  private readonly warn: (message: string) => void;
  private timer?: ReturnType<typeof setInterval>;
  private sweeping = false;
  private closed = false;

  constructor(private readonly options: SessionOutboxOptions) {
    this.intervalMs = Math.max(50, options.intervalMs ?? DEFAULT_INTERVAL_MS);
    this.maxFileBytes = Math.min(
      HARD_MAX_FILE_BYTES,
      options.maxFileBytes ?? envBytes(process.env.COSYNCING_SESSION_OUTBOX_MAX_BYTES) ?? HARD_MAX_FILE_BYTES,
    );
    this.warn = options.warn ?? ((message) => console.warn(`[session-outbox] ${message}`));
    this.removeJournaledDirectories();
  }

  issue(request: { tool: string; nativeSessionId: string; cwd: string }): SessionOutboxCapability | undefined {
    if (this.closed || !request.cwd || !request.nativeSessionId) return undefined;
    if (this.capabilities.size >= MAX_CAPABILITIES && !this.forgetOldestInactive()) {
      this.warn(`refused a capability for ${request.tool}: ${MAX_CAPABILITIES} are already issued`);
      return undefined;
    }
    let realCwd: string;
    try {
      realCwd = realpathSync(request.cwd);
      if (!lstatSync(realCwd).isDirectory()) return undefined;
    } catch {
      return undefined;
    }
    const outboxRoot = join(realCwd, SESSION_OUTBOX_ROOT);
    if (!ownedDirectory(dirname(outboxRoot)) || !ownedDirectory(outboxRoot)) return undefined;
    // Ours to ignore, whatever the repository's own ignore rules say.
    const ignore = join(outboxRoot, '.gitignore');
    if (!existsSync(ignore)) {
      try {
        writeFileSync(ignore, '*\n', { flag: 'wx', mode: 0o600 });
      } catch {
        /* raced, or the directory refuses writes: the capability below decides */
      }
    }
    const token = randomBytes(24).toString('base64url');
    const state: CapabilityState = {
      token,
      directory: join(outboxRoot, token),
      tool: request.tool,
      nativeSessionId: request.nativeSessionId,
      wasDeactivated: false,
      disposed: false,
      observed: new Map(),
    };
    if (!this.prepare(state, false)) return undefined;
    this.capabilities.set(token, state);
    this.writeJournal();
    return {
      directory: state.directory,
      activate: (owner) => this.activate(state, owner),
      deactivate: (owner) => this.deactivate(state, owner),
      dispose: () => this.disposeCapability(state),
    };
  }

  /** Retire every capability (broker shutdown). */
  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const state of [...this.capabilities.values()]) this.disposeCapability(state, false);
    this.writeJournal();
    this.stopTimer();
  }

  /** (Re)create the capability directory. `purge` discards what an earlier incarnation left. */
  private prepare(state: CapabilityState, purge: boolean): boolean {
    let stat: Stats | undefined;
    try {
      stat = lstatSync(state.directory);
    } catch {
      stat = undefined;
    }
    if (stat && (purge || !stat.isDirectory() || stat.isSymbolicLink())) {
      removeEntry(state.directory);
      stat = undefined;
    }
    if (!stat) {
      try {
        mkdirSync(state.directory, { mode: 0o700 });
      } catch {
        return false;
      }
    }
    try {
      return realpathSync(state.directory) === state.directory;
    } catch {
      return false;
    }
  }

  private activate(state: CapabilityState, owner: object): boolean {
    if (state.disposed || this.closed) return false;
    if (state.owner === undefined && this.activeCount() >= MAX_ACTIVE) {
      this.warn(`refused to activate a ${state.tool} capability: ${MAX_ACTIVE} are already active`);
      return false;
    }
    if (state.owner === undefined || state.wasDeactivated) {
      if (!this.prepare(state, state.wasDeactivated)) return false;
      state.observed.clear();
    }
    state.owner = owner;
    state.wasDeactivated = false;
    this.ensureTimer();
    return true;
  }

  private deactivate(state: CapabilityState, owner: object): void {
    if (state.owner !== owner) return;
    state.owner = undefined;
    state.wasDeactivated = true;
    state.observed.clear();
    removeEntry(state.directory);
    if (this.activeCount() === 0) this.stopTimer();
  }

  private disposeCapability(state: CapabilityState, journal = true): void {
    if (state.disposed) return;
    state.disposed = true;
    state.owner = undefined;
    state.observed.clear();
    removeEntry(state.directory);
    this.capabilities.delete(state.token);
    if (journal) this.writeJournal();
    if (this.activeCount() === 0) this.stopTimer();
  }

  private forgetOldestInactive(): boolean {
    for (const state of this.capabilities.values()) {
      if (state.owner === undefined) {
        this.disposeCapability(state);
        return true;
      }
    }
    return false;
  }

  private activeCount(): number {
    let count = 0;
    for (const state of this.capabilities.values()) if (state.owner !== undefined) count += 1;
    return count;
  }

  private ensureTimer(): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => void this.sweep(), this.intervalMs);
    this.timer.unref?.();
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One pass over every active capability. Passes never overlap. */
  private async sweep(): Promise<void> {
    if (this.sweeping || this.closed) return;
    this.sweeping = true;
    try {
      for (const state of [...this.capabilities.values()]) {
        if (state.owner !== undefined && !state.disposed && this.ready(state.owner)) await this.sweepOne(state, state.owner);
      }
    } finally {
      this.sweeping = false;
    }
  }

  private ready(owner: object): boolean {
    if (!this.options.ready) return true;
    try {
      return this.options.ready(owner);
    } catch {
      return false;
    }
  }

  private async sweepOne(state: CapabilityState, owner: object): Promise<void> {
    // The agent may have removed or replaced the directory; put ours back rather than follow it.
    if (!this.prepare(state, false)) return;
    const names: string[] = [];
    let complete = true;
    try {
      const dir = opendirSync(state.directory);
      try {
        for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
          if (names.length >= MAX_ENTRIES_PER_SWEEP) {
            complete = false;
            break;
          }
          names.push(entry.name);
        }
      } finally {
        dir.closeSync();
      }
    } catch {
      return;
    }
    if (complete) {
      for (const name of [...state.observed.keys()]) if (!names.includes(name)) state.observed.delete(name);
    }
    const now = Date.now();
    for (const name of names) {
      if (state.owner !== owner || state.disposed) return;
      const path = join(state.directory, name);
      let stat: Stats;
      try {
        stat = lstatSync(path);
      } catch {
        state.observed.delete(name);
        continue;
      }
      if (name.startsWith('.')) {
        // A write in progress. Only an abandoned one is cleaned up.
        if (now - stat.mtimeMs > PARTIAL_MAX_AGE_MS) removeEntry(path);
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        this.reject(state, name, path, 'it is not a regular file');
        continue;
      }
      if (stat.size > this.maxFileBytes) {
        this.reject(state, name, path, `it is larger than ${this.maxFileBytes} bytes`);
        continue;
      }
      const identity = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      const previous = state.observed.get(name);
      if (!previous || previous.identity !== identity) {
        // First sighting, or still changing: accept only once it holds still for a whole interval.
        state.observed.set(name, { identity, attempts: 0 });
        continue;
      }
      const bytes = readStable(path, stat, this.maxFileBytes);
      if (!bytes) {
        state.observed.delete(name);
        continue;
      }
      let result: SessionOutboxDeliveryResult;
      try {
        result = await this.options.deliver(owner, { name, bytes });
      } catch {
        result = 'refused';
      }
      if (state.owner !== owner || state.disposed) return;
      if (result === 'unowned') continue; // not published yet: the file waits for its owner
      if (result === 'refused' && ++previous.attempts < MAX_DELIVERY_ATTEMPTS) continue;
      if (result === 'refused') this.warn(`discarded ${state.tool} file after ${MAX_DELIVERY_ATTEMPTS} failed stores`);
      state.observed.delete(name);
      this.removeIfUnchanged(path, stat);
    }
  }

  private reject(state: CapabilityState, name: string, path: string, why: string): void {
    state.observed.delete(name);
    removeEntry(path);
    this.warn(`discarded a ${state.tool} session file because ${why}`);
  }

  /** Remove an accepted file unless the agent already put something else under its name. */
  private removeIfUnchanged(path: string, seen: Stats): void {
    try {
      const now = lstatSync(path);
      if (now.ino === seen.ino && now.dev === seen.dev) unlinkSync(path);
    } catch {
      /* already gone */
    }
  }

  private writeJournal(): void {
    if (!this.options.journalPath) return;
    try {
      atomicWriteJsonOwnerOnly(this.options.journalPath, {
        version: 1,
        directories: [...this.capabilities.values()].map((state) => state.directory),
      });
    } catch (error) {
      this.warn(`could not record capability directories: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Remove the capability directories an earlier process of this broker left behind. */
  private removeJournaledDirectories(): void {
    const path = this.options.journalPath;
    if (!path || !existsSync(path)) return;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { directories?: unknown };
      for (const directory of Array.isArray(parsed.directories) ? parsed.directories.slice(0, MAX_CAPABILITIES) : []) {
        if (typeof directory !== 'string') continue;
        // Only a path of exactly the shape this module creates, never anything a corrupted record names.
        const parent = dirname(directory);
        if (!TOKEN.test(basename(directory)) || basename(parent) !== 'session-outbox'
          || basename(dirname(parent)) !== '.cosyncing') continue;
        removeEntry(directory);
      }
    } catch {
      /* unreadable journal: leftover directories stay inert, since nothing maps to them */
    }
    this.writeJournal();
  }
}
