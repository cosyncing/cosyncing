/**
 * DeepSeek Harness adapter — round 1: discovery, live attach, and drive against
 * a running `dsh web` host.
 *
 * dsh is server-first. One host process owns the append-only session log, and
 * every client is a peer of it — its own browser UI included. That single fact
 * decides the whole posture:
 *
 *  - There is no ownership arbitration and no fork-on-write hazard: writes are
 *    RPCs into the one owner, so `live` is the natural attach mode and Drive is
 *    supported for every discovered session.
 *  - There is no resume: a session is attached by the host, not continued by a
 *    client, so `supportsResume` is false rather than "not implemented yet".
 *  - This adapter performs no process effects and never configures the host. It
 *    may DESCRIBE it ({@link DshAdapter.describeManagedHost}), which behind an
 *    explicit, default-off gate lets the broker start one when none is running
 *    and this machine has the binary. The broker stops only a process it can
 *    prove it started; a host the operator runs is never touched.
 *
 * The transport is two-part and lives in `server.ts`: unary RPCs over
 * `POST /api/<method>`, and two push-only WebSocket downlinks. {@link DshHostLink}
 * is what joins them — it holds one generation of both sockets, routes their
 * frames to the attached sessions, and drives the re-baseline when a generation
 * ends. dsh has no `since` replay, so a lost socket means the client's picture is
 * unverifiable and the only correct answer is to reopen and re-read.
 */
import {
  CLIENT_REVISION_WITH_TOLERANT_INTEGRATION_KIND_DECODE,
  EXTERNAL_HOST_DISCOVERY_BUDGET_MS,
  AgentOwnedSessionError,
  NativeSessionUnresumableError,
  PRODUCT_IDENTITY,
  SessionCreateTemporarilyUnavailableError,
  SessionNotFoundError,
  type AgentBackend,
  type AgentCapabilities,
  type AgentSetupDiagnosis,
  type AttachMode,
  type AvailabilityOptions,
  type ManagedHostDescriptor,
  type ManagedHostIdentityInputs,
  type ManagedHostReadinessFault,
  type ModelOption,
  type PromptInput,
  type SessionConnection,
  type SessionDiscoveryOptions,
  type SessionInfo,
  type SetupDiagnosisContext,
} from '@cosyncing/adapter-api';
import { diagnoseDshSetup, DSH_AGENT_ID, DSH_DISPLAY_NAME, resolveDshHome } from './diagnostics.ts';
import {
  DSH_CURRENT_VERSION,
  classifyDshVersion,
  decideManagedLaunch,
  dshVersionRefusal,
  parseDshVersion,
  type DshContractFamily,
  type DshProbeFetch,
} from './compatibility.ts';
import {
  DshAuthSession,
  dshCredentialScope,
  parseDshLaunchUrl,
  type DshCredentialStore,
} from './auth.ts';
import type { DshMuxSocketFactory } from './mux.ts';
import { DshRemoteArgs, DshRemoteClient } from './remote.ts';
import { DshRemoteHostLink } from './remote-host.ts';
import { describeDshFailure, type DshOutcome } from './envelope.ts';
import { DSH_PROTOCOL_PROBE_TIMEOUT_MS, selectDshProtocol } from './protocol.ts';
import { DshExecutableVersionReader } from './executable-version.ts';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DshDriveError, DshDriver, dshModelDisplayName, dshModelOptions } from './drive.ts';
import { dshSubagentParent, mapDshSession, type DshSessionSummary, type DshWorkspaceSummary } from './mapping.ts';
import { DshSessionConnection, type DshConnectionOptions } from './observe.ts';
import {
  DshDownlinks,
  DshRpcClient,
  resolveDshBaseUrl,
  verifyDshHostDescribe,
  type DshDownlinkDiagnostic,
  type DshDownlinkFrame,
  type DshFetch,
  type DshHostDescribe,
  type DshSocketFactory,
} from './server.ts';

/**
 * How many roster rows one sweep may ask `session.models` about, newest first.
 * The read is one local unary RPC (~tens of ms) and answers are cached by
 * (id, updatedAt), so the cap only bites on a cold sweep of a very large host.
 */
const DSH_ROSTER_MODEL_MAX = 64;

const LOG_PREFIX = `[${PRODUCT_IDENTITY.productName}]`;

/** Mux frame types that address one session and must reach its connection. */
const SESSION_MUX_FRAMES: readonly string[] = Object.freeze([
  'session/event',
  'session/subscribed',
  'session/projection',
  'session/queue',
  'session/jobs',
  'approval/requested',
  'approval/resolved',
  'question/requested',
  'question/resolved',
]);

/** Host frame types that address one session. */
const SESSION_HOST_FRAMES: readonly string[] = Object.freeze([
  'host/session-status',
  'host/agent-error',
  'host/session-removed',
]);

/**
 * How long a broker-started `dsh web` has to answer `host.describe`.
 *
 * Generous, because this is a server booting rather than a request: being wrong
 * in the short direction means killing a host that was about to work.
 */
export const DSH_MANAGED_HOST_READY_MS = 20_000;

/** How long a stop waits after SIGTERM before escalating. */
export const DSH_MANAGED_HOST_STOP_MS = 5_000;

/**
 * Frames a generation may accumulate while its `host.describe` probe is still
 * in flight, in COUNT and in BYTES. The probe answers in milliseconds against
 * a healthy host; a burst past either cap means the verifier is wedged — or
 * the endpoint is hostile — and the generation fails instead of buffering
 * without bound. The byte budget exists because each frame is already parsed
 * by the time it buffers: 1,000 frame-sized objects is exactly what an
 * unverified endpoint must not make us retain.
 */
const DSH_VERIFY_MAX_BUFFERED_FRAMES = 1_000;
const DSH_VERIFY_MAX_BUFFERED_BYTES = 4 * 1_048_576;

/**
 * The repo's shared truthy-env reading, so a new flag cannot drift into a new
 * spelling. Same four accepted values as every other `COSYNCING_*` gate.
 */
function envFlagEnabled(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(value?.trim() ?? '');
}

/** The hostnames that name this machine. `URL.hostname` keeps IPv6 brackets, so both spellings are listed. */
function isLoopbackHostname(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
}

/** The npm package whose manifest names the installed dsh version. */
const DSH_PACKAGE_NAME = '@deepseek-ai/dsh';
/** A manifest larger than this is not dsh's; reading it would only cost memory. */
const DSH_PACKAGE_MANIFEST_MAX_BYTES = 256 * 1024;

/**
 * The installed dsh version, read from its package manifest WITHOUT running dsh.
 *
 * This is the readiness path's evidence, and it runs on every roster sweep, so
 * it must not execute the agent CLI: a version probe is an execution, and the
 * package-wide rule is to read the manifest instead. The manifest is the same
 * fact the CLI prints — `dsh --version` reports the version of
 * `@deepseek-ai/dsh-app-boot`, which each release pins to its own number — and
 * it is what doctor already reads first.
 *
 * Two layouts are covered. A POSIX global install puts a symlink on PATH that
 * resolves into the package (`…/node_modules/@deepseek-ai/dsh/lib/bin.js`), so
 * the manifest is found walking up from the resolved file. npm on Windows puts
 * a `dsh.cmd` shim BESIDE `node_modules`, so the package is a child of the
 * shim's directory rather than a parent. Anything else — npx, a different
 * program called `dsh` — answers undefined, which is "no evidence", never a
 * guessed version.
 */
function readDshPackageVersion(executable: string): string | undefined {
  let start: string;
  try {
    start = dirname(realpathSync(executable));
  } catch {
    start = dirname(executable);
  }
  const candidates: string[] = [];
  for (let current = start, depth = 0; depth < 8; depth += 1) {
    candidates.push(join(current, 'package.json'));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  candidates.push(join(dirname(executable), 'node_modules', '@deepseek-ai', 'dsh', 'package.json'));
  for (const candidate of candidates) {
    try {
      const stat = statSync(candidate);
      if (!stat.isFile() || stat.size > DSH_PACKAGE_MANIFEST_MAX_BYTES) continue;
      const manifest = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: unknown; version?: unknown };
      if (manifest.name === DSH_PACKAGE_NAME && typeof manifest.version === 'string') return manifest.version;
    } catch {
      // Absent, unreadable, or not JSON: an unrelated directory on the way up.
    }
  }
  return undefined;
}

/**
 * The launch announcement, reassembled from whatever the child wrote when.
 *
 * `dsh web` prints `dsh web: <authenticated-url>` once it is listening, and that
 * line is the only source of the token. Two facts make a scanner necessary rather
 * than a regex over a finished string:
 *
 *  - output arrives in chunks. The token can be split across two reads, so a
 *    candidate that runs to the end of the buffer is INCOMPLETE, not absent, and
 *    must stay buffered rather than be dropped or emitted half.
 *  - the announcement can be interleaved with anything else the child writes.
 *    Scanning a bounded tail is what keeps a chatty host from growing the buffer
 *    without limit while still finding the line.
 *
 * A duplicate URL is reported once per launch: re-adopting the same token is a
 * no-op, and a NEW token is a new launch, which the session must see.
 */
export class DshLaunchScanner {
  static readonly MARKER = 'dsh web: ';
  private static readonly MAX_PENDING = 8_192;
  private static readonly KEEP_ON_OVERFLOW = 512;
  private pending = '';
  private readonly emitted = new Set<string>();

  feed(chunk: string): string[] {
    if (!chunk) return [];
    this.pending += chunk;
    if (this.pending.length > DshLaunchScanner.MAX_PENDING) {
      // Keep a tail long enough to hold a partial URL and its marker.
      this.pending = this.pending.slice(-DshLaunchScanner.KEEP_ON_OVERFLOW);
    }
    const found: string[] = [];
    for (;;) {
      const at = this.pending.indexOf(DshLaunchScanner.MARKER);
      if (at < 0) {
        // Nothing to complete here. Keep the tail in case a marker is split.
        this.pending = this.pending.slice(-DshLaunchScanner.MARKER.length);
        return found;
      }
      const start = at + DshLaunchScanner.MARKER.length;
      const rest = this.pending.slice(start);
      const end = rest.search(/\s/);
      if (end < 0) return found; // still arriving; do not consume the candidate
      const candidate = rest.slice(0, end);
      this.pending = rest.slice(end);
      if (candidate && !this.emitted.has(candidate)) {
        this.emitted.add(candidate);
        found.push(candidate);
      }
    }
  }

  reset(): void {
    this.pending = '';
    this.emitted.clear();
  }
}

export interface DshAdapterOptions {
  env?: Readonly<Record<string, string | undefined>>;
  /** Explicit base URL; otherwise the environment, otherwise the documented default. */
  baseUrl?: string;
  fetchImpl?: DshFetch;
  socketFactory?: DshSocketFactory;
  newRpcId?: () => string;
  setTimeout?: (handler: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  reconnectDelayMs?: number;
  /**
   * How an executable name becomes an absolute path, injected so a suite can
   * describe a machine with or without dsh installed without having either.
   */
  resolveExecutable?: (command: string) => string | undefined;
  /**
   * What the installed executable says about its own version.
   *
   * Injected so a suite can describe a machine with or without a given dsh
   * installed; when injected it is the answer for both checks below. Without it
   * the managed-launch preflight reads `<executable> --version` asynchronously
   * and caches it per executable identity, which the installed host answers with
   * a bare version and nothing else, and the readiness check reads the package
   * manifest beside the executable and never runs dsh (it is asked on every
   * roster sweep).
   */
  readExecutableVersion?: (command: string) => string | undefined;
  /** The user's home directory; injected so a suite never depends on the real one. */
  homeDir?: string;
  /** Test seam: the clock the fingerprint and version caches age against (default `Date.now`). */
  now?: () => number;
  /**
   * Where a verified 0.2 session cookie lives between broker runs.
   *
   * Injected rather than constructed here because the BROKER owns secure
   * persistence: an adapter that wrote its own credential file would be a plugin
   * deciding the platform's file-permission rules. Without one the 0.2 path still
   * works for the life of the process; it simply cannot survive a restart, and
   * says so instead of pretending.
   */
  credentialStore?: DshCredentialStore;
  /** WebSocket factory for the 0.2 stream carrier, which CAN send. Separate from `socketFactory` on purpose. */
  remoteSocketFactory?: DshMuxSocketFactory;
  /** Minting seam for prompt request ids, so a suite can assert the id a turn was started with. */
  newRequestId?: () => string;
  /** Where a managed host's `DSH_HOME` would point; also the credential scope's profile half. */
  dshHome?: string;
  /**
   * Test seams for the session connection. The verification guard
   * (`mutationReady`), the version refusal (`mutationRefusal`), the rpc/driver
   * wiring, and the close hook are NOT overridable: they are the authority
   * boundary, applied after this spread.
   */
  connection?: Omit<DshConnectionOptions, 'rpc' | 'driver' | 'channel' | 'onClosed' | 'mutationReady' | 'mutationRefusal'>;
}

/**
 * One generation of both downlinks, plus the session routing table that makes
 * them useful.
 *
 * Generations exist because the two sockets are one unit: dsh publishes session
 * events on the mux stream and lifecycle on the host stream with no cross-stream
 * ordering guarantee and no replay cursor, so a client that lost one of them
 * cannot know what it missed on either. Ending the generation, reopening both,
 * re-verifying the host, and letting each session re-baseline from its fresh
 * `session/subscribed` is the only honest recovery.
 *
 * Routing is GATED on that verification: frames arriving before the generation's
 * `host.describe` validates are buffered per generation and replayed only after
 * it succeeds, discarded when it fails — an open socket proves a port, not a dsh
 * host, and unverified state must never reach a session.
 */
export class DshHostLink {
  private readonly connections = new Map<string, DshSessionConnection>();
  private readonly downlinks: DshDownlinks;
  private readonly diagnostics: DshDownlinkDiagnostic[] = [];
  private started = false;
  private describe?: DshHostDescribe;
  private ready = false;
  /**
   * Frames held until the current generation's `host.describe` verifies. Until
   * then the peer is an open socket, not a proven dsh host, and its frames must
   * not reach sessions. A failed probe fails the generation, which DISCARDS the
   * buffer — the re-baseline after reconnect re-reads everything afresh.
   */
  private preVerificationFrames: DshDownlinkFrame[] = [];
  private preVerificationBytes = 0;
  private readonly verifyMaxBufferedBytes: number;

  constructor(readonly rpc: DshRpcClient, options: {
    baseUrl: string;
    socketFactory?: DshSocketFactory;
    setTimeout?: (handler: () => void, ms: number) => unknown;
    clearTimeout?: (handle: unknown) => void;
    reconnectDelayMs?: number;
    /** Test knob for the retained-bytes budget; production uses the module constant. */
    verifyMaxBufferedBytes?: number;
  }) {
    this.verifyMaxBufferedBytes = options.verifyMaxBufferedBytes && options.verifyMaxBufferedBytes > 0
      ? options.verifyMaxBufferedBytes
      : DSH_VERIFY_MAX_BUFFERED_BYTES;
    this.downlinks = new DshDownlinks(
      {
        baseUrl: options.baseUrl,
        ...(options.socketFactory ? { socketFactory: options.socketFactory } : {}),
        ...(options.setTimeout ? { setTimeout: options.setTimeout } : {}),
        ...(options.clearTimeout ? { clearTimeout: options.clearTimeout } : {}),
        ...(options.reconnectDelayMs !== undefined ? { reconnectDelayMs: options.reconnectDelayMs } : {}),
      },
      {
        onFrame: (frame) => this.route(frame),
        onOpen: (generation) => {
          void this.verify(generation);
        },
        onLost: (generation, reason) => this.onGenerationLost(generation, reason),
        onDiagnostic: (diagnostic) => {
          // Contained: an undecodable frame or a socket hiccup is recorded and
          // the stream continues. Only a lost socket or `stream/error` ends the
          // generation.
          this.diagnostics.push(diagnostic);
          if (this.diagnostics.length > 100) this.diagnostics.shift();
        },
      },
    );
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.downlinks.start();
  }

  stop(): void {
    this.started = false;
    this.ready = false;
    this.preVerificationFrames = [];
    this.preVerificationBytes = 0;
    this.downlinks.stop();
  }

  register(connection: DshSessionConnection): void {
    this.connections.set(connection.info.id, connection);
    this.start();
  }

  /**
   * Identity-guarded on purpose: the broker's `replaceConnection` installs a
   * session's NEW connection first and closes the superseded one afterwards
   * (fire-and-forget), so a close keyed by session id alone would evict the
   * replacement's routing entry — and stop the shared sockets under it.
   */
  unregister(sessionId: string, connection?: DshSessionConnection): void {
    if (connection && this.connections.get(sessionId) !== connection) return;
    this.connections.delete(sessionId);
    // Nobody is attached, so holding two sockets open against the host would be
    // work with no reader. A later attach starts a fresh generation.
    if (this.connections.size === 0) this.stop();
  }

  get isReady(): boolean {
    return this.ready;
  }

  get hostDescribe(): DshHostDescribe | undefined {
    return this.describe;
  }

  get generation(): number {
    return this.downlinks.generation;
  }

  recordedDiagnostics(): readonly DshDownlinkDiagnostic[] {
    return this.diagnostics;
  }

  /**
   * Readiness is BOTH sockets open AND a `host.describe` whose shape validates.
   * An open socket only proves something accepted an upgrade; the describe is
   * what proves the thing behind it speaks this contract. Frames received while
   * the probe is in flight are buffered and replayed through the same routing
   * path only AFTER verification succeeds — unverified host state never reaches
   * a session.
   */
  private async verify(generation: number): Promise<void> {
    const outcome = await this.rpc.call<unknown>('host.describe', {});
    if (generation !== this.downlinks.generation) return; // superseded mid-probe
    if (!outcome.ok) {
      this.downlinks.failGeneration('host.describe did not answer');
      return;
    }
    const verified = verifyDshHostDescribe(outcome.value);
    if (!verified.ok) {
      this.downlinks.failGeneration('host.describe shape did not validate');
      return;
    }
    this.describe = verified.value;
    this.ready = true;
    const buffered = this.preVerificationFrames;
    this.preVerificationFrames = [];
    this.preVerificationBytes = 0;
    for (const frame of buffered) this.route(frame);
  }

  private onGenerationLost(generation: number, reason: string): void {
    this.ready = false;
    this.preVerificationFrames = [];
    this.preVerificationBytes = 0;
    // Said out loud because it is otherwise invisible. The diagnostics buffer
    // below is in-memory and surfaced nowhere, so a rotation that took an
    // unrelated call down with it left no trace to correlate against — which is
    // what made the intermittent create failure a code read rather than a log
    // read. The reason is our own literal and the origin carries no credential.
    console.warn(
      `${LOG_PREFIX} dsh downlink generation ${generation} ended (${reason}); `
      + `re-baselining against ${this.rpc.origin}`,
    );
    // A unary answer arriving after the generation ended describes a state
    // nothing has re-baselined, so epoch-bound in-flight calls fail retryable
    // instead. Host-scoped calls opt out; see DshRpcClient.abortInFlight.
    this.rpc.abortInFlight();
    for (const connection of this.connections.values()) connection.onGenerationLost();
  }

  private route(frame: DshDownlinkFrame): void {
    if (frame.frameType === 'stream/error') {
      // A control signal, not host state: it ends the generation even while the
      // verifier is still in flight, and the buffer dies with the generation.
      this.downlinks.failGeneration('stream/error frame');
      return;
    }
    if (!this.ready) {
      if (this.preVerificationFrames.length >= DSH_VERIFY_MAX_BUFFERED_FRAMES
          || this.preVerificationBytes + frame.bytes > this.verifyMaxBufferedBytes) {
        this.downlinks.failGeneration('host verification did not keep up with the inbound frame volume');
        return;
      }
      this.preVerificationFrames.push(frame);
      this.preVerificationBytes += frame.bytes;
      return;
    }
    const sessionId = typeof frame.payload.sessionId === 'string' ? frame.payload.sessionId : undefined;
    if (!sessionId) return;
    const connection = this.connections.get(sessionId);
    if (!connection) return;
    if (frame.stream === 'mux' && SESSION_MUX_FRAMES.includes(frame.frameType)) {
      connection.handleMuxFrame(frame);
      return;
    }
    if (frame.stream === 'host' && SESSION_HOST_FRAMES.includes(frame.frameType)) {
      connection.handleHostFrame(frame);
    }
  }
}

export class DshAdapter implements AgentBackend {
  readonly id = DSH_AGENT_ID;
  readonly displayName = DSH_DISPLAY_NAME;
  /**
   * Registered for every client, shown only to those that can decode it.
   *
   * Replaces the `COSYNCING_ENABLE_DSH` gate. One of that flag's two reasons
   * was roster tolerance — a dsh row made a pre-tolerance client throw on
   * `http-websocket` and lose every agent — which the broker now settles per
   * client. Its other reason, that the row's actions all fail with no host
   * running, is not a registration question at all: absence is a diagnosis and
   * an empty session list, which is what an operator needs to SEE rather than
   * something to hide behind a variable they must already know to set.
   *
   * The floor is the INTEGRATION-KIND tolerance, not the later attach-mode one:
   * `http-websocket` is the only value in this row a released client could fail
   * to decode, and `live` has existed since the first contract. The registration
   * suite pins that reasoning against drift.
   */
  readonly minimumClientRevision = CLIENT_REVISION_WITH_TOLERANT_INTEGRATION_KIND_DECODE;
  /**
   * Every read here crosses to a host this broker does not own and cannot
   * restart, and a leg is three RPCs at 30 seconds each. Unbudgeted, one
   * unresponsive host would hold the roster for every OTHER agent too.
   */
  readonly discoveryBudgetMs = EXTERNAL_HOST_DISCOVERY_BUDGET_MS;
  /**
   * The host is EXTERNAL: `dsh web` runs with or without this broker, so its
   * lifecycle is governed by proven ownership rather than by assumption. See
   * {@link DshAdapter.describeManagedHost}.
   */
  readonly integration = {
    externalHost: { managed: true as const },
    sessionRetention: 'foreground' as const,
  };
  /**
   * `live` only. dsh has no client-driven resume (the host attaches sessions)
   * and no native artifact signal. Approvals are per tool call, which is what
   * the host asks for.
   *
   * `supportsModelSwitch` is true: `session.models` and `session.selectModel`
   * are wired, and a per-prompt override is applied as the durable session
   * selection the host actually models.
   *
   * `supportsNativeFileInput` is true. A 0.2 host takes images as inline
   * prompt parts and any other file through its upload route (a per-session
   * receipt named by a `file` prompt part), so both reach the agent. The legacy
   * 0.1 contract takes images only and has no file route, so there a non-image
   * is refused outright. This flag governs whether the client offers an attach
   * control at all, and it is a per-agent fact rather than a per-file one.
   *
   * `observe` is NOT offered: dsh serves one undifferentiated client contract, so
   * an "observe" attach would hold the same full Drive authority as `live` and
   * the word would be a lie. A genuinely read-only connection needs an upstream
   * read-only credential first.
   */
  readonly capabilities: AgentCapabilities = {
    integrationKind: 'http-websocket',
    attachModes: ['live'],
    supportsObserve: false,
    supportsResume: false,
    supportsLiveAttach: true,
    supportsCrossClientDriveSharing: true,
    supportsNativeArtifact: false,
    supportsNativeFileInput: true,
    supportsModelSwitch: true,
    permissionGranularity: 'per-tool',
  };

  private readonly options: DshAdapterOptions;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private rpcClient?: DshRpcClient;
  private link?: DshHostLink;
  private remoteAuth?: DshAuthSession;
  private remoteHost?: DshRemoteHostLink;
  private readonly catalogWatchers = new Set<() => void>();
  /** The authenticated probe's result, never the anonymous family fingerprint. */
  private remoteReadiness?: DshOutcome<unknown>;
  /** The last contract fingerprint, with the moment it was taken. */
  private protocolChoice?: { family: DshContractFamily | null; at: number; detail?: string; timedOut?: true };
  /**
   * The availability read's roster, for the discovery that follows it in the same
   * roster leg. The registry hands both calls the leg's one signal, so that signal
   * is the key: nothing outside that leg can match it.
   */
  private legRoster?: { signal: AbortSignal; outcome: Awaited<ReturnType<DshRemoteHostLink['roster']>> };
  /** `dsh --version` for the managed-launch preflight, off the event loop and cached per executable. */
  private readonly executableVersion: DshExecutableVersionReader;
  private readonly now: () => number;
  /** Bytes of child output not yet completed into a line, across announcement chunks. */
  private readonly managedOutput = new DshLaunchScanner();
  /**
   * Where the owned launch in progress stands on its launch URL: `awaiting`
   * from the launch's first forwarded output until its URL is `read`. A launch
   * ending resets it.
   */
  private managedLaunchUrl: 'none' | 'awaiting' | 'read' = 'none';
  /** Workspace titles learned from a live `workspace/follow` baseline, with the moment they were read. */
  private remoteWorkspaceBaseline?: { at: number; titles: Map<string, string>; archived: Set<string> };
  private static readonly DSH_WORKSPACE_TITLES_TTL_MS = 5 * 60_000;
  /**
   * sessionId → the model identity the last sweep resolved, keyed by the row's
   * `updatedAt`. `session.list` carries no model field of any kind (MEASURED
   * 2026-08-27: 13 projection keys on the live host, none model-bearing), so the
   * roster's only source is a per-session `session.models` read. The cache keeps
   * the steady state at zero extra RPCs: a row whose `updatedAt` moved — or that
   * is running — is re-read, everything else reuses the held answer.
   */
  private readonly rosterModelCache = new Map<string, {
    updatedAt?: number;
    model: string;
    currentModel: NonNullable<SessionInfo['currentModel']>;
  }>();

  constructor(options: DshAdapterOptions = {}) {
    this.options = options;
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.executableVersion = new DshExecutableVersionReader({ now: this.now, env: process.env });
  }

  private baseUrl(): string {
    return resolveDshBaseUrl(this.env, this.options.baseUrl);
  }

  /**
   * Where a managed host would run from. Injected first, then the environment.
   *
   * The final fallback is `homedir()` rather than `'.'`. A relative home is not
   * a smaller version of a wrong home: it makes every derived path — the config
   * root, the profile the `web` template resolves — depend on the directory the
   * broker happened to start in, and a broker started as a service starts from
   * `/`. The Kimi adapter shipped the same shape and a native Windows run
   * measured what it cost, so this one is closed on the same evidence rather
   * than waiting to be measured separately.
   */
  private homeDir(): string {
    return this.options.homeDir ?? this.env.HOME ?? this.env.USERPROFILE ?? homedir();
  }

  private rpc(): DshRpcClient {
    this.rpcClient ??= new DshRpcClient({
      baseUrl: this.baseUrl(),
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
      ...(this.options.newRpcId ? { newRpcId: this.options.newRpcId } : {}),
      ...(this.options.setTimeout ? { setTimeout: this.options.setTimeout } : {}),
      ...(this.options.clearTimeout ? { clearTimeout: this.options.clearTimeout } : {}),
    });
    return this.rpcClient;
  }

  /** The one host link, created lazily so a broker with no dsh installed opens no socket. */
  hostLink(): DshHostLink {
    this.link ??= new DshHostLink(this.rpc(), {
      baseUrl: this.baseUrl(),
      ...(this.options.socketFactory ? { socketFactory: this.options.socketFactory } : {}),
      ...(this.options.setTimeout ? { setTimeout: this.options.setTimeout } : {}),
      ...(this.options.clearTimeout ? { clearTimeout: this.options.clearTimeout } : {}),
      ...(this.options.reconnectDelayMs !== undefined ? { reconnectDelayMs: this.options.reconnectDelayMs } : {}),
    });
    return this.link;
  }

  /**
   * Availability is a verified `host.describe` on the configured base URL.
   *
   * The response carries NO server identity — `version` is a placeholder the
   * product does not maintain — so this proves the contract, not the process.
   * See {@link verifyDshHostDescribe} for the residual and the upstream ask.
   */
  /**
   * dsh's host is `dsh web` — a program the operator runs, and one the broker
   * may start for them on this machine only.
   *
   * Two refusals are deliberate and are the whole safety content of this method:
   *
   * NOT LOOPBACK. A configured base URL pointing anywhere but this machine
   * describes somebody else's process on somebody else's host. It is described
   * with no locator and no launch, so the broker can neither start it nor form
   * an opinion about who owns it — the only correct posture toward a remote
   * address.
   *
   * NPX-ONLY INSTALLS. dsh is commonly run as `npx @deepseek-ai/dsh web`, which
   * leaves no binary on PATH. That is reported as "cannot be launched" rather
   * than papered over by invoking `npx`, because doing so would let a broker
   * fetch and execute code from the network as a side effect of starting up.
   * An operator who wants that runs it themselves, and the broker then finds a
   * host already serving.
   *
   * A NON-DEFAULT PORT IS NOT LAUNCHABLE, and this is the third refusal. The
   * locator watches whatever port the operator configured, so a launch that does
   * not BIND that port would describe one address and start a host at another —
   * the broker would then watch an empty port, conclude its child never became
   * ready, and stop it, while the host it actually started keeps running
   * somewhere else. Making the two agree needs a source-verified bind/port flag
   * for `dsh web`, and this adapter does not have one: the DSH roadmap requires
   * the exact invocation, profile/home, bind behavior, working directory and
   * environment to be source-verified before implementation, and only the bare
   * default invocation has been physically exercised. So exactly that one
   * configuration is launchable and every other is described, watched, and left
   * for the operator to start.
   */
  /**
   * The resolved base URL, which is what `identityKey` below is, for an
   * environment this adapter is not necessarily running in.
   *
   * `null` for an address that cannot be resolved at all — the same refusal
   * `describeManagedHost` makes, and for the same reason: an unusable address
   * names no host, so it must not match one either.
   *
   * Resolved from the passed environment ALONE, deliberately ignoring this
   * instance's injected `options.baseUrl`: the answer must be a property of the
   * environment being asked about, and a diagnosis comparing against it resolves
   * from an environment too. An instance override leaking in here would make the
   * two sides disagree about the same machine.
   */
  managedHostIdentity(inputs: ManagedHostIdentityInputs): string | null {
    try {
      return resolveDshBaseUrl(inputs.env);
    } catch {
      return null;
    }
  }

  async describeManagedHost(): Promise<ManagedHostDescriptor | null> {
    let baseUrl: string;
    try {
      baseUrl = this.baseUrl();
    } catch {
      return null; // an unusable configured address describes nothing
    }
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      return null;
    }
    const loopback = isLoopbackHostname(url.hostname);
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    // The launch NAMES the port it was described for.
    //
    // It used to be `dsh web` with no flags, which serves the default address,
    // so a host configured anywhere else was watchable but not startable —
    // starting one would have watched an empty port, called the child dead, and
    // stopped it while the host it really started kept serving somewhere else.
    // That restriction was correct while the only invocation whose behaviour was
    // known was the flagless one.
    //
    // `--port` is now source-verified rather than assumed: `dsh --profile web
    // --help` documents `--host <host>` and `--port <port>` as first-class
    // options ("listen port; pass 0 to let the OS pick a free one") and gives
    // `--port 8080` as a worked example. Two native Windows runs booted
    // `dsh web --port N` and reached it over the RPC dialect. So the launch can
    // honestly produce a host at the address the locator watches, for any
    // loopback port, and an operator who moves dsh off 3080 gets a managed host
    // instead of a watched-only one.
    //
    // `--host` is deliberately NOT passed, and that is what bounds this to IPv4
    // loopback and `localhost`: dsh's own default bind is what those two resolve
    // to, so omitting the flag cannot disagree with the described address. The
    // IPv6 loopback form keeps its watched-but-never-launched status rather than
    // having a `--host ::1` behaviour invented for it.
    const launchableHost = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
    const launchable = loopback && launchableHost && url.protocol === 'http:'
      && Number.isInteger(port) && port > 0 && port <= 65_535;
    const executable = launchable ? this.resolveDshExecutable() : undefined;
    // A binary on PATH is not yet a binary that may be started. The invocation
    // comes from the compatibility module's plan, which is the only place the
    // per-family launch flags are verified, so the no-browser guard cannot be
    // bypassed by a caller that builds its own argv. An executable whose family
    // has no verified unattended launch describes itself as startable-but-not-
    // launchable (launch: null) and stays connectable, which is the same shape
    // the adapter already uses for a host on an address it does not own. A
    // version that is not on the qualified list is not started either, and the
    // readiness check refuses a host at this address for the same version (see
    // `installedVersionRefusal`) rather than connecting to one somebody else
    // started.
    //
    // A missing or unusable executable is an absent fact, not an exception: the
    // broker describes the host on every readiness poll and supervision tick,
    // where a throw would surface as an adapter failure rather than as a host
    // that cannot be started. The default read never runs on the event loop and
    // is cached per executable identity; see `DshExecutableVersionReader`.
    const executableVersion = executable === undefined
      ? undefined
      : this.options.readExecutableVersion
        ? this.options.readExecutableVersion(executable)
        : await this.executableVersion.read(executable);
    const launchDecision = executable === undefined
      ? { allowed: false as const }
      : decideManagedLaunch(executableVersion, port);
    return {
      identityKey: baseUrl,
      // rc.2 awaits runProfile in its CLI process, and its Windows npm launcher
      // remains alive with that process. This fact qualifies only that build.
      ...(launchDecision.allowed && parseDshVersion(executableVersion)?.raw === DSH_CURRENT_VERSION
        ? { launchKeepsServerForeground: true } : {}),
      locator: loopback && Number.isInteger(port) && port > 0
        ? { kind: 'tcp-port', port }
        : { kind: 'unknown' },
      launch: (executable !== undefined && launchDecision.allowed)
        ? {
          command: executable,
          // Family-qualified, including `--no-open` for the remote family: the
          // installed 0.2 web bundle opens a browser by default, and a broker
          // starting a host unattended must not be the thing that pops one.
          args: [...launchDecision.plan.args],
          // Watching files by polling instead of inotify. The physical DSH
          // qualification on this platform found the host needs it — inotify
          // instances were exhausted host-wide (121/128 in use), and a `dsh web`
          // that cannot watch its own workspace reports no changes rather than
          // failing loudly, which is the worst way for this to go wrong.
          //
          // `DSH_HOME` is named explicitly for the same reason Kimi names its
          // home: the adapter resolves the config root from ITS environment,
          // which is not required to be the broker's, and a child that inherited
          // a different one would serve a different profile than the adapter
          // diagnosed and reported. Less severe here than for Kimi — DSH locates
          // its host by port, so a mismatched home cannot make the lookup miss —
          // but a managed host serving the wrong profile is still wrong, and the
          // pinned `cwd` below is already deriving from the same resolution.
          env: { CHOKIDAR_USEPOLLING: '1', DSH_HOME: resolveDshHome(this.env, this.homeDir()) },
          // Pinned, not inherited: a broker running as a service starts from `/`,
          // and a host that resolves anything against its cwd would then behave
          // differently depending on how the broker was launched. dsh keeps its
          // profiles under `~/.dsh`, so a home-rooted cwd cannot change which
          // profile the default `web` template resolves to.
          cwd: this.homeDir(),
        }
        : null,
      // No `version`: dsh's `host.describe.version` is a documented placeholder,
      // and recording a placeholder as evidence would be worse than recording
      // nothing — it reads like a fact.
      ...(loopback && Number.isInteger(port) && port > 0 ? { serving: { port } } : {}),
      readyTimeoutMs: DSH_MANAGED_HOST_READY_MS,
      stopGraceMs: DSH_MANAGED_HOST_STOP_MS,
    };
  }

  // ── Which contract this endpoint speaks ────────────────────────────────────

  /**
   * How long a family decision is reused before the port is fingerprinted again.
   *
   * The probe is two GETs, and discovery runs on a schedule; re-fingerprinting
   * every sweep would double the traffic to a local host for an answer that
   * changes exactly once per upgrade. Five minutes is shorter than any plausible
   * "upgrade and wait for cosyncing to notice" window an operator would tolerate.
   */
  private static readonly DSH_PROTOCOL_TTL_MS = 5 * 60_000;

  /**
   * How long a fingerprint that TIMED OUT answers the roster's availability
   * read before the port is asked again.
   *
   * Only a timeout is kept. A refused connection or an unrecognised answer
   * costs milliseconds and is the state most likely to change (an operator
   * starting `dsh web`), so it is re-read on every call as before. A port that
   * accepts and never answers costs the whole probe deadline each time; without
   * this every roster sweep paid it again. Only the roster's read consults it:
   * readiness, attach, Create and every other path fingerprint afresh.
   */
  private static readonly DSH_PROTOCOL_TIMEOUT_RETRY_MS = 30_000;

  /** The configured address, or undefined when it cannot be resolved at all. */
  private baseUrlOrUndefined(): string | undefined {
    try {
      return this.baseUrl();
    } catch {
      return undefined;
    }
  }

  // ── Whether the dsh installed here may be used at all ───────────────────────

  /**
   * Where `dsh` is, by the one rule the managed launch and the readiness check
   * share.
   *
   * From the adapter's OWN environment when it was given one, as `DSH_HOME` is:
   * an adapter built for another environment (a suite's `env: {}`, a probe's
   * prepared environment) describes that machine, not whichever machine runs
   * it. With no environment injected it is this process's PATH, exactly as the
   * broker has always resolved it.
   */
  private resolveDshExecutable(): string | undefined {
    if (this.options.resolveExecutable) return this.options.resolveExecutable('dsh');
    if (this.options.env === undefined) return Bun.which('dsh') ?? undefined;
    const path = Object.entries(this.env).find(([name]) => name.toUpperCase() === 'PATH')?.[1];
    return path ? Bun.which('dsh', { PATH: path }) ?? undefined : undefined;
  }

  /**
   * Why the host at the configured address may not be used, or undefined.
   *
   * The refusal covers exactly what the evidence covers. The configured address
   * must be on THIS machine, because the installed binary says nothing about a
   * process elsewhere; dsh must be installed where this adapter looks; and its
   * version must be readable. Then anything but a qualified version is refused,
   * by the same rule and in the same words as the managed launch. Missing
   * evidence (npx, another machine, a `dsh` that is some other program) is not
   * a refusal: the contract probe decides, as it always has.
   *
   * Asked before every use rather than cached, and cheap enough to be: one PATH
   * lookup and a few small file reads, never a process. An operator who
   * reinstalls a qualified build is admitted on the next sweep.
   */
  private installedVersionRefusal(): string | undefined {
    const baseUrl = this.baseUrlOrUndefined();
    if (baseUrl === undefined) return undefined;
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      return undefined;
    }
    if (!isLoopbackHostname(url.hostname)) return undefined;
    const executable = this.resolveDshExecutable();
    if (executable === undefined) return undefined;
    let installed: string | undefined;
    try {
      installed = this.options.readExecutableVersion
        ? this.options.readExecutableVersion(executable)
        : readDshPackageVersion(executable);
    } catch {
      return undefined;
    }
    const verdict = classifyDshVersion(installed);
    return verdict.status === 'unsupported' ? dshVersionRefusal(verdict.version.raw) : undefined;
  }

  /** Every product path that would talk to the host asks this first, before any request. */
  private assertInstalledVersionAccepted(): void {
    const refusal = this.installedVersionRefusal();
    if (refusal !== undefined) throw new Error(refusal);
  }

  /**
   * Create's readiness boundary, asked by the broker BEFORE `canCreateSession`.
   *
   * A refused version also makes `canCreateSession` false, but the broker can
   * only turn a `false` into its generic "temporarily unavailable" sentence. The
   * reason reaches the app only as this typed refusal, which the broker answers
   * with a 503 carrying the message and `dsh-version-unsupported`. Nothing is
   * sent to the host. A qualified version, or no local evidence, returns, and
   * the broker's readiness check decides as before.
   */
  async prepareCreateSession(): Promise<void> {
    const refusal = this.installedVersionRefusal();
    if (refusal !== undefined) {
      throw new SessionCreateTemporarilyUnavailableError(refusal, 'dsh-version-unsupported');
    }
  }

  /**
   * The web contract family to speak, chosen by a read-only fingerprint.
   *
   * Two rules govern this, and both were established by the review of the
   * transport that sits behind them:
   *
   *  - A 401/403 on the 0.2 carrier is EVIDENCE OF 0.2, never a reason to try the
   *    0.1 RPCs. The probe classifies a refusal as `remote-0.2 / auth-required`,
   *    so this method returns remote and the failure surfaces as "enroll the
   *    host" rather than as a legacy route-not-found.
   *  - A port that answers nothing recognizable keeps the legacy path. That is
   *    not a fallback attempt: the legacy path's own writes are gated behind a
   *    verified `host.describe`, which such a port cannot pass, so what is
   *    preserved is the 0.1 suite's behaviour and the existing diagnosis, not a
   *    licence to issue anything.
   *
   * The decision is cached per address. A family change is an upgrade, and the
   * fingerprint cost of noticing it on every discovery sweep is not worth the
   * minutes it would save.
   */
  private async protocolFamily(signal?: AbortSignal): Promise<DshContractFamily> {
    const baseUrl = this.baseUrlOrUndefined();
    if (baseUrl === undefined) return 'legacy-0.1';
    const now = this.now();
    const cached = this.protocolChoice;
    if (cached && cached.family !== null && now - cached.at < DshAdapter.DSH_PROTOCOL_TTL_MS) return cached.family;
    const decision = await selectDshProtocol({
      baseUrl,
      ...(this.options.fetchImpl
        ? { fetchImpl: this.options.fetchImpl as unknown as DshProbeFetch }
        : {}),
      ...(signal ? { signal } : {}),
    });
    this.protocolChoice = {
      family: decision.family,
      at: now,
      ...('detail' in decision ? { detail: decision.detail } : {}),
      ...('timedOut' in decision && decision.timedOut ? { timedOut: true as const } : {}),
    };
    if (signal?.aborted && decision.family) return decision.family;
    return decision.family ?? 'legacy-0.1';
  }

  /** The last fingerprint timed out, recently enough to stand (see {@link DSH_PROTOCOL_TIMEOUT_RETRY_MS}). */
  private fingerprintTimedOut(): boolean {
    const cached = this.protocolChoice;
    if (!cached?.timedOut) return false;
    const age = this.now() - cached.at;
    return age >= 0 && age < DshAdapter.DSH_PROTOCOL_TIMEOUT_RETRY_MS;
  }

  /** Why this endpoint has no recognized contract, when that is the finding. */
  get protocolDiagnosis(): string | undefined {
    return this.protocolChoice?.detail;
  }

  /** The credential identity for this endpoint: one enrollment per (address, profile). */
  private credentialScope(baseUrl: string): string {
    return dshCredentialScope(baseUrl, this.options.dshHome ?? resolveDshHome(this.env, this.homeDir()));
  }

  private authSession(baseUrl: string): DshAuthSession {
    this.remoteAuth ??= new DshAuthSession({
      baseUrl,
      scope: this.credentialScope(baseUrl),
      ...(this.options.credentialStore ? { store: this.options.credentialStore } : {}),
    });
    return this.remoteAuth;
  }

  /**
   * The 0.2 host link, built on first use.
   *
   * Lazy for the same reason the legacy link is: a broker with no dsh host
   * running must not open a socket, a credential read, or an exchange on account
   * of a roster sweep. Nothing here happens until a code path that actually
   * serves the endpoint asks for it.
   */
  private remote(): DshRemoteHostLink {
    if (this.remoteHost) return this.remoteHost;
    const baseUrl = this.baseUrl();
    const auth = this.authSession(baseUrl);
    const client = new DshRemoteClient({
      baseUrl,
      headers: () => auth.authHeaders(),
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
      ...(this.options.newRpcId ? { newRpcId: this.options.newRpcId } : {}),
      ...(this.options.setTimeout ? { setTimeout: this.options.setTimeout } : {}),
      ...(this.options.clearTimeout ? { clearTimeout: this.options.clearTimeout } : {}),
    });
    this.remoteHost = new DshRemoteHostLink({
      baseUrl,
      auth,
      remote: client,
      onHostChanged: () => { this.remoteWorkspaceBaseline = undefined; },
      onCatalogChanged: () => {
        for (const notify of this.catalogWatchers) {
          try { notify(); } catch { /* one retired listener cannot suppress the others */ }
        }
      },
      ...(this.options.remoteSocketFactory ? { socketFactory: this.options.remoteSocketFactory } : {}),
      ...(this.options.setTimeout ? { setTimeout: this.options.setTimeout } : {}),
      ...(this.options.clearTimeout ? { clearTimeout: this.options.clearTimeout } : {}),
      ...(this.options.reconnectDelayMs !== undefined ? { reconnectDelayMs: this.options.reconnectDelayMs } : {}),
    });
    return this.remoteHost;
  }

  watchSessionCatalog(_sessionId: string, onChange: () => void): () => void {
    this.catalogWatchers.add(onChange);
    return () => { this.catalogWatchers.delete(onChange); };
  }

  /** Whether the 0.2 remote family is in force for this endpoint right now. */
  private async usingRemoteHost(signal?: AbortSignal): Promise<boolean> {
    return (await this.protocolFamily(signal)) === 'remote-0.2';
  }

  /**
   * Whether an unready managed host is the host's problem or ours.
   *
   * Asked after readiness fails and BEFORE supervision touches the process, and
   * answered with one GET plus one file read. The distinction matters more than
   * the diagnosis does: 0.2 puts an authentication fence in front of every route
   * a readiness probe uses, so an unenrolled cookie and a dead host produce the
   * SAME `false` from `isAvailable`. Recovery's answer to `false` is to stop the
   * process it owns and start another, which against a host that is running
   * perfectly well and simply does not know us yet is not a repair but a
   * killing -- and the replacement cannot authenticate either, so the cycle
   * repeats until the crash-loop budget runs out, with the operator's own
   * `dsh web` dead in the middle of it.
   *
   * Anonymous 401 identifies the protocol family, not service health. Retain
   * the authenticated probe's failure so a service error still reaches normal
   * ownership-checked recovery, while enrollment and configuration faults do
   * not spend a restart.
   *
   * A `{ kind: 'host' }` answer is deliberately the common case. Nothing here
   * may prevent recovery from restarting a host that really has died, so the
   * adapter claims the fault only on positive evidence of its own inability.
   */
  async managedHostReadinessFault(): Promise<ManagedHostReadinessFault> {
    const baseUrl = this.baseUrlOrUndefined();
    if (baseUrl === undefined) {
      return {
        kind: 'adapter',
        remedy: 'address',
        detail: 'the configured DeepSeek Harness address cannot be resolved, so no host at it can be reached',
      };
    }
    // Forced re-probe: this is asked precisely because something changed, and a
    // five-minute-old family decision is not evidence about the present.
    this.protocolChoice = undefined;
    const decision = await selectDshProtocol({
      baseUrl,
      ...(this.options.fetchImpl
        ? { fetchImpl: this.options.fetchImpl as unknown as DshProbeFetch }
        : {}),
    });
    if (decision.family !== 'remote-0.2') return { kind: 'host' };
    // Something is answering the 0.2 contract. An installed version this build
    // has not qualified is the reason readiness said no, and it is OUR refusal:
    // restarting the host would start the same unqualified build, or nothing at
    // all, since the launch is refused for the same version.
    const refusal = this.installedVersionRefusal();
    if (refusal !== undefined) return { kind: 'adapter', remedy: 'contract', detail: refusal };
    // Now: can WE talk to it?
    const auth = this.authSession(baseUrl);
    if (auth.reason === 'host-or-origin-refused') {
      return {
        kind: 'adapter',
        remedy: 'address',
        detail: `${auth.detail} The host is running; cosyncing is pointed at an address it does not answer.`,
      };
    }
    const readiness = this.remoteReadiness;
    if (readiness && !readiness.ok) {
      const failure = readiness.failure;
      if (failure.kind === 'rpc' && [
        'gateway/method-unavailable', 'gateway/definition-unavailable',
        'gateway/unknown-endpoint', 'gateway/signature-invalid', 'gateway/arguments-invalid',
      ].includes(failure.code)) {
        return { kind: 'adapter', remedy: 'contract', detail: `DeepSeek Harness readiness: ${describeDshFailure(failure)}` };
      }
      if (failure.kind === 'transport' && (
        ['invalid-envelope', 'rpc-id-mismatch', 'route-not-allowed'].includes(failure.reason)
        || failure.status === 404
      )) {
        return { kind: 'adapter', remedy: 'contract', detail: `DeepSeek Harness readiness: ${describeDshFailure(failure)}` };
      }
      if (failure.kind === 'rpc' || (failure.reason !== 'unauthenticated' && failure.reason !== 'forbidden')) {
        return { kind: 'host' };
      }
    }
    const credential = await this.enrollmentState(baseUrl);
    if (credential === 'unreachable') {
      return {
        kind: 'adapter',
        remedy: 'storage',
        detail: 'cosyncing could not read its DeepSeek Harness credential store, so it cannot authenticate '
          + `to the running host at ${new URL(baseUrl).host}. Run \`${PRODUCT_IDENTITY.primaryBinary} repair\`.`,
      };
    }
    if (credential === 'absent') {
      return {
        kind: 'adapter',
        remedy: 'credential',
        detail: `the DeepSeek Harness host at ${new URL(baseUrl).host} is running, but cosyncing has no `
          + `session for it. Run \`${PRODUCT_IDENTITY.primaryBinary} dsh connect\` and paste the URL dsh printed.`,
      };
    }
    if (auth.reason === 'credential-refused' || auth.state !== 'authenticated') {
      return { kind: 'adapter', remedy: 'credential', detail: auth.detail };
    }
    return { kind: 'host' };
  }

  /** Whether this endpoint's enrollment is present, absent, or unreadable. */
  private async enrollmentState(baseUrl: string): Promise<'present' | 'absent' | 'unreachable'> {
    const store = this.options.credentialStore;
    if (!store) return 'absent';
    try {
      const stored = await store.load(this.credentialScope(baseUrl));
      if (!stored) return 'absent';
      return stored.expiresAt !== undefined && stored.expiresAt <= Date.now() ? 'absent' : 'present';
    } catch {
      return 'unreachable';
    }
  }

  /**
   * The broker's managed-launch output, fed here rather than read from a journal.
   *
   * The host prints its authenticated URL exactly once, and the token inside it
   * is the only credential that exists until the exchange is done. Two properties
   * make this the right intake point: the bytes are the child's real output (the
   * failure journal is redacted, and a redacted token is not a token), and the
   * adapter is the component that knows which endpoint it is configured for —
   * which is what turns "a URL appeared" into "the URL for the host I own".
   */
  observeManagedOutput(chunk: string): void {
    const baseUrl = this.baseUrlOrUndefined();
    if (baseUrl === undefined) return;
    if (this.managedLaunchUrl === 'none') this.managedLaunchUrl = 'awaiting';
    for (const raw of this.managedOutput.feed(chunk)) {
      try {
        const parsed = parseDshLaunchUrl(raw, baseUrl);
        const auth = this.authSession(baseUrl);
        auth.adoptLaunchToken(parsed.token);
        this.managedLaunchUrl = 'read';
        // Kick the exchange off now. Readiness will call `ensure()` too, but an
        // exchange that waits for the first probe is an exchange that spends the
        // host's startup budget on a queue.
        void auth.ensure();
      } catch {
        // A URL that does not match the configured endpoint is not an error to
        // quote back: it names a launch token, and the honest answer is that this
        // announcement was not for us.
        continue;
      }
    }
  }

  /**
   * The owned launch is over: forget its token, keep any cookie it earned.
   *
   * The token is per-process, so its lifetime ended with the process. The cookie
   * did not: it is signed under the host's secret for thirty days and outlives
   * both this broker and that host's restart, so throwing it away at the wrong
   * moment would make an operator re-enroll a host that is still perfectly
   * authenticated. `reason` is why the launch ended, which changes nothing here
   * and is exactly the point — no ending is a reason to destroy a working
   * credential.
   */
  managedLaunchEnded(_reason: string): void {
    this.managedOutput.reset();
    this.managedLaunchUrl = 'none';
    this.remoteAuth?.releaseLaunchToken(true);
  }

  /**
   * Whether an owned launch is in progress (the broker has started forwarding
   * its output) and this adapter has not read its launch URL yet.
   *
   * A stored cookie lets the host pass readiness before the URL it printed has
   * been forwarded: in a managed-launch capture on 0.2.2-rc.5, 3 of 14
   * restarts were ready first, and the start returned with the new token
   * unread. Renewal then has no current token, and a 30-day cookie expires
   * with nothing to renew it. While this says yes the broker forwards the
   * output a few more polls after readiness. Readiness itself stays
   * {@link isAvailable}. Every owned launch is a 0.2 host, because the legacy
   * family has no verified `--no-open` and `decideManagedLaunch` refuses to
   * start it, so an owned launch is always expected to print a URL.
   */
  awaitingManagedOutput(): boolean {
    return this.managedLaunchUrl === 'awaiting';
  }

  /**
   * Readiness for a managed start or a supervision check: {@link isAvailable},
   * minus the remembered fingerprint timeout. A host the broker is starting or
   * judging is asked afresh, so a timeout from before it was (re)started can
   * never fail its readiness window; the roster's own reads keep the memory.
   */
  async isManagedHostReady(options?: AvailabilityOptions): Promise<boolean> {
    if (this.protocolChoice?.timedOut) this.protocolChoice = undefined;
    return (await this.availability(options, false)) === true;
  }

  /**
   * The roster's legs pass their signal, and only they are answered from a
   * remembered fingerprint timeout (see {@link DSH_PROTOCOL_TIMEOUT_RETRY_MS}).
   * A caller with no signal, such as a single-session lookup, asks the port.
   *
   * A timeout, fresh or remembered, throws instead of answering false. Something
   * holds the port and has not said what it is, so this is no refusal: the
   * registry counts the leg as failed and keeps the sessions it last listed, as
   * it did when such a leg ran until it was abandoned. Answering false would be
   * recorded as a good sweep with no sessions, and every dsh row would vanish. A
   * definite refusal (nothing listening, an unrecognised contract) still answers
   * false.
   */
  async isAvailable(options?: AvailabilityOptions): Promise<boolean> {
    const answer = await this.availability(options, options?.signal !== undefined);
    if (answer === 'timed-out') {
      throw new Error(
        `The DeepSeek Harness address accepted a connection but did not answer its contract check within ${DSH_PROTOCOL_PROBE_TIMEOUT_MS / 1000} s.`,
      );
    }
    return answer;
  }

  private async availability(options: AvailabilityOptions | undefined, roster: boolean): Promise<boolean | 'timed-out'> {
    this.remoteReadiness = undefined;
    this.legRoster = undefined;
    if (roster && this.fingerprintTimedOut()) return 'timed-out';
    // Before any request. An unqualified install is unavailable however well its
    // host answers: the 0.2 routes and auth survived the upgrade that broke live
    // updates, so a host that answers is exactly the case that half-works.
    if (this.installedVersionRefusal() !== undefined) return false;
    let rpc: DshRpcClient;
    try {
      rpc = this.rpc();
    } catch {
      return false; // an unusable configured base URL is "not available", not a crash
    }
    const remote = await this.usingRemoteHost(options?.signal);
    // Something holds the port and did not answer a status-only GET within its
    // deadline. It cannot serve a roster either, and asking it over the legacy
    // RPC would wait for that request's own, much longer, deadline.
    // Only a fingerprint taken just now can carry `timedOut`: a stored one is
    // probed again unless it named a family.
    if (this.protocolChoice?.timedOut) return 'timed-out';
    if (remote) {
      // An authenticated roster read, not a socket: availability answers "can
      // this endpoint serve cosyncing", and opening the carrier to ask it would
      // make every roster sweep a WebSocket handshake against a host nobody has
      // opened a session for.
      const outcome = await this.remote().roster(options?.signal);
      this.remoteReadiness = outcome;
      // The discovery that follows in this leg reads the same roster; it takes
      // this answer instead of asking the host a second time.
      if (outcome.ok && options?.signal) this.legRoster = { signal: options.signal, outcome };
      return outcome.ok;
    }
    // Host-scoped, so a downlink generation rotating mid-probe must not answer
    // "unavailable" for a host that is answering fine.
    const outcome = await rpc.call<unknown>('host.describe', {}, {
      generationLoss: 'host-scoped',
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    if (!outcome.ok) return false;
    return verifyDshHostDescribe(outcome.value).ok;
  }

  async diagnoseSetup(context: SetupDiagnosisContext): Promise<AgentSetupDiagnosis> {
    // Doctor reads the SAME store under the SAME scope as the running adapter,
    // which is the only reason its enrollment answer means anything. The scope is
    // recomputed from this adapter's own options rather than passed in, so the two
    // cannot drift into looking at different files.
    return diagnoseDshSetup(context, {
      ...(this.options.baseUrl ? { baseUrl: this.options.baseUrl } : {}),
      ...(this.options.credentialStore ? { credentialStore: this.options.credentialStore } : {}),
      ...(this.options.dshHome ? { dshHome: this.options.dshHome } : {}),
    });
  }

  /**
   * Roster sweep over `session.list`, titled from each row's projections block
   * and located by its workspace.
   *
   * `blank` sessions are listed rather than hidden: the shipped adapters do not
   * filter empty sessions out of discovery, and a blank row is exactly what a
   * user sees after creating a session in the host's own UI and not yet typing.
   */
  async discoverSessions(options?: SessionDiscoveryOptions): Promise<SessionInfo[]> {
    // The registry asks `isAvailable` first; attach and create call this directly.
    if (this.installedVersionRefusal() !== undefined) return [];
    if (await this.usingRemoteHost(options?.signal)) return this.discoverRemoteSessions(options);
    const cancel = options?.signal ? { signal: options.signal } : {};
    const list = await this.rpc().call<{ items?: unknown }>('session.list', {}, cancel);
    if (!list.ok) return [];
    const workspaces = await this.workspaceTitles(options?.signal);
    const items = Array.isArray(list.value?.items) ? list.value.items : [];
    const sessions: SessionInfo[] = [];
    for (const raw of items) {
      const summary = (raw ?? {}) as DshSessionSummary;
      const id = typeof summary.sessionId === 'string' ? summary.sessionId : undefined;
      const workspaceTitle = id ? workspaces.get(id) : undefined;
      const mapped = mapDshSession(summary, workspaceTitle ? { workspaceTitle } : {});
      if (!mapped) continue;
      // `updatedAfter` is an authoritative bound, but an active session stays
      // eligible however old its last write is.
      if (options?.updatedAfter !== undefined
          && mapped.status === 'idle'
          && mapped.updatedAt !== undefined
          && mapped.updatedAt < options.updatedAfter) {
        continue;
      }
      sessions.push(mapped);
    }
    await this.overlayRosterModels(sessions, options?.signal);
    return sessions;
  }


  /**
   * The 0.2 roster: `session/list`, titled from the workspace baseline.
   *
   * Two field-level notes, because both change what a user sees:
   *
   *  - `agentAvailable=false` identifies a cold agent, not a deleted session.
   *    The native command routes resume ordinary cold sessions when needed.
   *  - cached `modelSelection` is session-specific. Its next selection intent
   *    takes precedence over the last used model; an unselected session has
   *    no invented host-wide default.
   */
  private async discoverRemoteSessions(options?: SessionDiscoveryOptions): Promise<SessionInfo[]> {
    const held = this.legRoster;
    this.legRoster = undefined;
    const list = held && options?.signal && held.signal === options.signal
      ? held.outcome
      : await this.remote().roster(options?.signal);
    if (!list.ok) return [];
    const titles = await this.remoteWorkspaceTitles(options?.signal);
    // Cached roster projections can predate durable title/model changes. The
    // cold-safe projection route folds the actual log without activating an
    // agent. Bound the extra reads, and retain the hint if a read cannot answer.
    const refreshed = new Map<string, unknown>();
    const cold = list.value.items.filter((raw) => {
      const row = raw as DshSessionSummary & { agentAvailable?: unknown };
      return row?.agentAvailable === false && typeof row.sessionId === 'string'
        && !(options?.updatedAfter !== undefined && row.running !== true
          && typeof row.updatedAt === 'number' && row.updatedAt < options.updatedAfter);
    }).sort((a, b) => Number((b as DshSessionSummary).updatedAt ?? 0) - Number((a as DshSessionSummary).updatedAt ?? 0))
      .slice(0, DSH_ROSTER_MODEL_MAX);
    await Promise.all(cold.map(async (raw) => {
      if (options?.signal?.aborted) return;
      const row = raw as DshSessionSummary;
      const id = row.sessionId as string;
      const outcome = await this.remote().call<unknown>('session/projections', DshRemoteArgs.projections(id), {
        generationLoss: 'host-scoped', ...(options?.signal ? { signal: options.signal } : {}),
      });
      if (!outcome.ok || !outcome.value || typeof outcome.value !== 'object') return;
      const block = outcome.value as { kind?: unknown; asOfSeq?: unknown; values?: unknown };
      // rc.2 answers an untagged `{asOfSeq, values}`; 0.2.2 tags it `sequenced`,
      // or answers `migration-required` with cache hints and no seq for a stored
      // session in an older format. Only an exact sequenced read replaces the
      // list hint; a migration answer leaves the roster's own cached hint alone.
      // The seq check below already refuses the migration shape the source
      // defines; this refuses any other tagged answer even if it carries a seq.
      if (block.kind !== undefined && block.kind !== 'sequenced') return;
      if (!Number.isSafeInteger(block.asOfSeq) || Number(block.asOfSeq) < -1
          || !block.values || typeof block.values !== 'object' || Array.isArray(block.values)) return;
      const held = row.projections as { asOfSeq?: unknown } | undefined;
      if (typeof held?.asOfSeq === 'number' && Number(block.asOfSeq) < held.asOfSeq) return;
      refreshed.set(id, { kind: 'sequenced', asOfSeq: block.asOfSeq, values: block.values });
    }));
    const sessions: SessionInfo[] = [];
    for (const raw of list.value.items) {
      const summary = (raw ?? {}) as DshSessionSummary & { agentAvailable?: unknown };
      const id = typeof summary.sessionId === 'string' ? summary.sessionId : undefined;
      const workspaceTitle = id ? titles.get(id) : undefined;
      const mapped = mapDshSession(id && refreshed.has(id) ? { ...summary, projections: refreshed.get(id) } : summary, {
        ...(workspaceTitle ? { workspaceTitle } : {}),
        // The native prompt/select/command routes resume ordinary cold sessions.
        driveSupported: !id || !this.remoteWorkspaceBaseline?.archived.has(id),
      });
      if (!mapped) continue;
      if (id && this.remoteWorkspaceBaseline?.archived.has(id) && mapped.control) mapped.control.drive.reason = 'This session is archived in DeepSeek Harness; unarchive it in the native client first.';
      if (options?.updatedAfter !== undefined
          && mapped.status === 'idle'
          && mapped.updatedAt !== undefined
          && mapped.updatedAt < options.updatedAfter) {
        continue;
      }
      sessions.push(mapped);
    }
    return sessions;
  }

  /**
   * sessionId -> its workspace's title, from the bounded `workspace/follow` baseline.
   *
   * The link uses a bounded disposable carrier when no session is attached.
   * Closing it after the baseline preserves discovery without an idle socket.
   */
  private async remoteWorkspaceTitles(signal?: AbortSignal): Promise<Map<string, string>> {
    const cached = this.remoteWorkspaceBaseline;
    if (cached && Date.now() - cached.at < DshAdapter.DSH_WORKSPACE_TITLES_TTL_MS) return cached.titles;
    const titles = new Map<string, string>();
    const outcome = await this.remote().workspaces(signal);
    if (!outcome.ok) return cached?.titles ?? titles;
    for (const raw of outcome.value.items) {
      const workspace = (raw ?? {}) as DshWorkspaceSummary;
      const workspaceId = typeof workspace.workspaceId === 'string' ? workspace.workspaceId : '';
      const title = typeof workspace.title === 'string' && workspace.title
        ? workspace.title
        : typeof workspace.path === 'string' ? workspace.path : undefined;
      if (!workspaceId || !title) continue;
      for (const sessionId of outcome.value.sessionIds.get(workspaceId) ?? []) titles.set(sessionId, title);
    }
    this.remoteWorkspaceBaseline = { at: Date.now(), titles, archived: outcome.value.archivedSessionIds };
    return titles;
  }

  /**
   * Seed each roster row's model identity from `session.models`.
   *
   * The client (by policy) never renders a raw provider-qualified model id
   * inline, and before this only the ATTACH path paid the per-session read —
   * so an unopened dsh session showed no model at all on the roster (the
   * 2026-08-27 physical pass). Bounded: the newest {@link DSH_ROSTER_MODEL_MAX}
   * rows are eligible, reads run concurrently against the local host, a failed
   * read reuses the held answer rather than blanking the row, and the cache
   * answers unchanged idle rows without any RPC.
   */
  private async overlayRosterModels(sessions: SessionInfo[], signal?: AbortSignal): Promise<void> {
    if (sessions.length === 0) return;
    const eligible = [...sessions]
      .sort((a, b) => (b.updatedAt ?? -1) - (a.updatedAt ?? -1))
      .slice(0, DSH_ROSTER_MODEL_MAX);
    await Promise.all(eligible.map(async (row) => {
      const held = this.rosterModelCache.get(row.id);
      const fresh = held !== undefined && row.status === 'idle' && held.updatedAt === row.updatedAt;
      if (!fresh && !signal?.aborted) {
        const identity = await this.sessionModelIdentity(row.id);
        if (identity) {
          if (this.rosterModelCache.size >= 2048) this.rosterModelCache.clear();
          this.rosterModelCache.set(row.id, { updatedAt: row.updatedAt, ...identity });
          row.model = identity.model;
          row.currentModel = identity.currentModel;
          return;
        }
      }
      if (held) {
        row.model = held.model;
        row.currentModel = held.currentModel;
      }
    }));
  }

  /** One `session.models` read folded to the two info fields, or nothing. Never a throw. */
  private async sessionModelIdentity(sessionId: string): Promise<{
    model: string;
    currentModel: NonNullable<SessionInfo['currentModel']>;
  } | undefined> {
    try {
      const catalog = await new DshDriver(this.rpc()).models(sessionId);
      const current = catalog.current;
      if (!current) return undefined;
      const label = dshModelDisplayName(catalog.groups, current.provider, current.model);
      return {
        model: current.model,
        currentModel: {
          providerID: current.provider,
          modelID: current.model,
          ...(label ? { label } : {}),
          ...(current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}),
        },
      };
    } catch {
      return undefined;
    }
  }

  /** sessionId → its workspace's display name, separate from the conversation title. */
  private async workspaceTitles(cancel?: AbortSignal): Promise<Map<string, string>> {
    const titles = new Map<string, string>();
    const outcome = await this.rpc().call<{ items?: unknown }>(
      'workspace.list',
      {},
      cancel ? { signal: cancel } : {},
    );
    if (!outcome.ok) return titles;
    const items = Array.isArray(outcome.value?.items) ? outcome.value.items : [];
    for (const raw of items) {
      const workspace = (raw ?? {}) as DshWorkspaceSummary;
      const title = typeof workspace.title === 'string' && workspace.title
        ? workspace.title
        : typeof workspace.path === 'string' ? workspace.path : undefined;
      if (!title || !Array.isArray(workspace.sessionIds)) continue;
      for (const sessionId of workspace.sessionIds) {
        if (typeof sessionId === 'string') titles.set(sessionId, title);
      }
    }
    return titles;
  }

  /**
   * `mode === 'live'` is REQUIRED. Every other mode — including an absent one —
   * is refused.
   *
   * An absent mode looks harmless and is the dangerous case, because of how the
   * broker keys owners. `Hub.key` folds an absent mode and `'observe'` onto the
   * bare `tool:id` key while an explicit `live` gets `tool:id#live`, and the
   * join rule is ONE-WAY: a `#live` request folds onto an existing bare owner
   * that already reports live/driving, but a bare request never folds onto an
   * existing `#live` owner. So accepting "no mode" as live authority makes this
   * order produce TWO owners for one session:
   *
   *   1. the foreground client attaches `mode='live'`  → `dsh:<id>#live`
   *   2. a background watcher attaches with no mode    → `dsh:<id>` (a SECOND
   *      full-authority connection, because dsh has no observe surface to
   *      degrade it to)
   *
   * and {@link DshHostLink} routes by session id alone, so registering the
   * second SILENTLY REPLACES the first as the only frame recipient: the
   * foreground client goes quiet while both connections can still write, and
   * closing the second stops the shared downlinks under the first.
   *
   * Kimi can afford a permissive absent mode because there a bare attach yields
   * an authority-free observe connection. dsh has no such object — one
   * undifferentiated client contract, no read-only credential — so the only
   * safe answer to "no mode" is to refuse it and keep exactly one owner key.
   */
  async attach(sessionId: string, mode?: AttachMode): Promise<SessionConnection> {
    if (mode === 'resume') {
      throw new Error('dsh sessions are attached by the host; there is no client-driven resume');
    }
    if (mode === 'observe') {
      // dsh has no read-only credential: an observe attach would hold full Drive
      // authority, so the adapter refuses rather than lending the word to a lie.
      throw new Error('dsh serves one undifferentiated client contract; there is no read-only observe attach');
    }
    if (mode !== 'live') {
      throw new Error(
        'a dsh attach must request mode=live explicitly; an implicit attach would put a second '
        + 'full-authority owner on the bare session key and silently take over live frame delivery',
      );
    }
    // After the mode checks, which must stay first (they refuse with no host
    // contact at all), and before anything that reads the host.
    this.assertInstalledVersionAccepted();
    const known = (await this.discoverSessions()).find((session) => session.id === sessionId);
    const info: SessionInfo = known ?? {
      id: sessionId,
      tool: this.id,
      // Same parent half of the roster link the mapped rows carry. The
      // synthesized fallback is still a real session that can own children.
      nativeId: sessionId,
      title: '',
      status: 'idle',
      attachMode: 'live',
      launchSurface: 'unknown',
    };
    // The composer's model picker preselects from `info.currentModel`, and the
    // roster read this info came from maps no model at all — so without this
    // seed the picker sits blank until the FIRST PROMPT's `request/header`
    // publishes one. `session.models` is the authoritative per-session read and
    // is already allowlisted, so ask it here.
    //
    // Best effort by design: a host that cannot answer leaves both fields
    // absent and the `request/header` path stays the fallback. An attach must
    // not fail over a picker seed.
    if (await this.usingRemoteHost()) return this.attachRemoteSession(info);
    const identity = await this.sessionModelIdentity(sessionId);
    if (identity) {
      info.model = identity.model;
      info.currentModel = identity.currentModel;
    }
    const link = this.hostLink();
    let connection: DshSessionConnection;
    connection = new DshSessionConnection(info, {
      // Caller/test knobs first; the authority fields come AFTER the spread so
      // no injected option can weaken them.
      ...(this.options.connection ?? {}),
      rpc: this.rpc(),
      driver: new DshDriver(this.rpc()),
      // Mutations ride the verified generation only: while the link is unready
      // (first probe, or re-verifying after a generation loss) the host state a
      // write would act on has not been proven, so the connection refuses.
      mutationReady: () => link.isReady,
      mutationRefusal: () => this.installedVersionRefusal(),
      // Pass the connection's own identity so a close arriving after a
      // replacement attach cannot unregister the replacement.
      onClosed: (id) => link.unregister(id, connection),
    });
    link.register(connection);
    return connection;
  }


  /**
   * Attach through the 0.2 link.
   *
   * The channel is built first and handed to the connection, then registered:
   * the connection needs its read/write seam at construction, and the follow
   * stream must not open against a connection that does not exist yet.
   *
   * Mutations are gated on `isReady`, which for this family means an issued
   * cookie AND a verified event generation — the two things that make an answer
   * attributable. Registering starts the carrier; readiness arrives with the
   * `ready` frame, and until then writes are refused rather than queued.
   */
  private attachRemoteSession(info: SessionInfo): SessionConnection {
    const host = this.remote();
    // A subagent child is read through its parent's address; the plain session
    // address is refused for a child on both 0.2 builds.
    const channel = host.channel(info.id, dshSubagentParent(info));
    const connection = new DshSessionConnection(info, {
      ...(this.options.connection ?? {}),
      channel,
      mutationReady: () => host.isReady,
      // Re-asked per write: an install that changes under an attached session
      // stops its writes with the reason, instead of letting them reach a host
      // this build was never qualified against.
      mutationRefusal: () => this.installedVersionRefusal(),
      onClosed: (id) => host.unregister(id, connection),
    });
    host.register(connection, channel);
    return connection;
  }

  /** Create is available only while a host is reachable and owns at least one workspace. */
  async canCreateSession(): Promise<boolean> {
    // A port that did not answer its contract check in time cannot create either.
    if (!(await this.isAvailable().catch(() => false))) return false;
    if (await this.usingRemoteHost()) {
      // An authenticated 0.2 host answers `session/create` with an empty request
      // — captured, not inferred, from 0.2.0-rc.2, where the host created a
      // session on a machine whose `workspace/follow` baseline listed NO
      // workspaces. Gating creation on that registry asks the wrong question:
      // the answer used to be "there is nowhere to put it" on a host that was
      // perfectly willing to make one, which hid the create affordance on every
      // fresh host. Readiness is proven again, and more strongly, immediately
      // before the write; this preflight runs on roster sweeps, so it stays a
      // cheap authenticated read rather than a carrier open.
      return true;
    }
    return (await this.workspaces()).length > 0;
  }

  /**
   * The pre-session model catalog, from the host-wide `llm.models` RPC.
   *
   * Presence of this method is what opens the create dialog's model picker at
   * all (the broker gates `canSelectModelAtCreation` and the models route on
   * it), and the rows are flattened through the SAME mapper the attached
   * session's picker uses, so a selection validated here decodes exactly like
   * the one a prompt later sends.
   *
   * A failed read THROWS: the broker turns that into a retryable 503
   * MODEL_CATALOG_UNAVAILABLE on both the models route and create-time
   * validation, while an empty array would render as a silently empty picker —
   * or worse, a misleading 409 "no longer available" for a valid selection.
   */
  async listModels(): Promise<ModelOption[]> {
    this.assertInstalledVersionAccepted();
    if (await this.usingRemoteHost()) return dshModelOptions(await this.remote().modelCatalog());
    return dshModelOptions(await new DshDriver(this.rpc()).catalog());
  }

  /**
   * Every adapter-level write first proves the endpoint speaks the contract
   * RIGHT NOW. A `canCreateSession` preflight minutes earlier says nothing
   * about the process on the port at write time, so the write path verifies
   * itself rather than trusting an earlier sweep.
   */
  private async requireVerifiedHost(): Promise<void> {
    this.assertInstalledVersionAccepted();
    if (await this.usingRemoteHost()) {
      // Authenticated AND holding a current event generation. A 0.2 host has no
      // `describe` to ask, and a cookie alone would let a write through while the
      // event stream that authorizes an answer is unverified.
      const verified = await this.remote().verify();
      if (!verified.ok) {
        throw new Error('the DeepSeek Harness host did not pass verification; the write was not issued');
      }
      return;
    }
    const outcome = await this.rpc().call<unknown>('host.describe', {}, { generationLoss: 'host-scoped' });
    if (!outcome.ok || !verifyDshHostDescribe(outcome.value).ok) {
      throw new Error('the DeepSeek Harness host did not pass verification; the write was not issued');
    }
  }

  /**
   * Create a session, in the requested workspace when one was requested.
   *
   * Creating the WORKSPACE is out of round 1 (`workspace.create` is not on the
   * method allowlist), so a NAMED directory with no registered workspace is
   * refused with that fact rather than silently landing the session somewhere
   * else. No directory named is not that case: 0.2 creates from an empty request
   * (captured on 0.2.0-rc.2), and the legacy family picks the host's first
   * registered workspace.
   *
   * Verification happens immediately before EACH write — the create, and the
   * optional rename or model selection — not once at the top: a describe before
   * `workspace.list` says nothing about the process on the port when the write
   * lands. Once the create has succeeded the method returns the created session
   * even if a follow-up write then fails — both are cosmetic next to the
   * session's existence, and reporting a creation failure for a session that
   * exists invites a duplicating retry.
   *
   * A requested `model` is applied AFTER the create through
   * `session.selectModel`, the only model route this host has (dsh has no
   * per-prompt or per-create model field). dsh model selections are durable
   * session state, so the fresh session simply starts out running it.
   */
  async createSession(opts?: {
    directory?: string;
    title?: string;
    model?: PromptInput['model'];
  }): Promise<SessionInfo> {
    // The same typed refusal as the readiness boundary, so a caller that skips
    // it is told the same thing; before the workspace read below, which would
    // otherwise reach the host first.
    await this.prepareCreateSession();
    const remoteHost = await this.usingRemoteHost();
    const directory = opts?.directory?.replace(/\/+$/, '');
    // Which workspace the session lands in is decided in two steps, and the
    // second one is family-specific.
    //
    // A caller that NAMED a directory always gets that directory or a refusal,
    // both families: silently placing a session somewhere else is how files get
    // written into the wrong project. What is NOT a question anyone gets to ask
    // by refusing is the case where no directory was named at all. There, the
    // legacy family still needs the workspace id its RPC takes, while 0.2 has a
    // captured answer — an empty request, which the host serves by choosing its
    // own default — and an empty workspace registry is a normal state of a fresh
    // host rather than a reason to refuse the user.
    let workspaceId: string | undefined;
    /** What the registry knew about the workspace that will hold the session. */
    let registered: { title: string; path: string } | undefined;
    if (directory) {
      const chosen = (await this.workspaces())
        .find((workspace) => workspace.path.replace(/\/+$/, '') === directory);
      if (!chosen) {
        throw new Error(
          `no DeepSeek Harness workspace is registered for ${directory}; add it in the host, then retry`,
        );
      }
      workspaceId = chosen.workspaceId;
      registered = { title: chosen.title, path: chosen.path };
    } else if (!remoteHost) {
      const [first] = await this.workspaces();
      if (!first) {
        throw new Error('the DeepSeek Harness host has no workspace to create a session in');
      }
      workspaceId = first.workspaceId;
      registered = { title: first.title, path: first.path };
    }
    const driver = remoteHost ? undefined : new DshDriver(this.rpc());
    await this.requireVerifiedHost();
    const created = remoteHost
      ? await this.remote().createSession(workspaceId === undefined ? {} : { workspaceId })
      : await driver!.create(workspaceId!);
    let title = opts?.title;
    if (title) {
      // The session EXISTS upstream from here on. A failed re-verification or
      // a failed rename must NOT surface as a create failure: the caller (and
      // especially a scheduled send, which records the session id only after
      // this method returns) would retry and create a duplicate. The rename is
      // cosmetic, so a failed rename leaves the conversation unnamed.
      try {
        await this.requireVerifiedHost();
        title = remoteHost
          ? await this.remote().renameSession(created.sessionId, title)
          : await driver!.rename(created.sessionId, title);
      } catch {
        title = undefined;
      }
    }
    let currentModel: SessionInfo['currentModel'];
    const requestedModel = opts?.model;
    if (requestedModel) {
      // Same partial-success rule as the rename: the session already exists, so
      // a failed selection degrades to the tool default rather than reporting
      // a create failure that a retry would duplicate. dsh has no `variant`
      // notion; the broker validates the selection against this adapter's own
      // catalog before this call, so what arrives here is a servable route.
      try {
        await this.requireVerifiedHost();
        const selected = remoteHost
          ? await this.remote().selectModelHost(created.sessionId, {
            provider: requestedModel.providerID,
            model: requestedModel.modelID,
            ...(requestedModel.reasoningEffort ? { reasoningEffort: requestedModel.reasoningEffort } : {}),
          })
          : await driver!.selectModel(created.sessionId, {
          provider: requestedModel.providerID,
          model: requestedModel.modelID,
          ...(requestedModel.reasoningEffort ? { reasoningEffort: requestedModel.reasoningEffort } : {}),
        });
        // Advertised on the returned info so the composer preselects what was
        // asked for without waiting for a session.models round trip.
        currentModel = {
          providerID: selected.provider,
          modelID: selected.model,
          ...(selected.reasoningEffort ? { reasoningEffort: selected.reasoningEffort } : {}),
        };
      } catch {
        currentModel = undefined;
      }
    }
    // Where the session actually landed. When the registry decided it, that
    // answer was already in hand. When the HOST decided it — the 0.2 case, where
    // an empty request is what the captured contract sends — `session/create`
    // answers with only an id, so the roster is the one place the real cwd and
    // the host's own default title are written down. One bounded read, and a read
    // that has not caught up leaves both unset rather than inventing them; the
    // next discovery sweep fills them, and neither is worth reporting a creation
    // failure over for a session that now exists.
    let landing: { title?: string; cwd?: string } = registered
      ? { cwd: registered.path }
      : {};
    if (!registered) {
      try {
        const landed = (await this.discoverSessions())
          .find((session) => session.id === created.sessionId);
        if (landed) {
          landing = {
            ...(landed.title ? { title: landed.title } : {}),
            ...(landed.cwd ? { cwd: landed.cwd } : {}),
          };
        }
      } catch {
        /* the row is cosmetic next to the session's existence */
      }
    }
    return {
      id: created.sessionId,
      tool: this.id,
      // The parent half of the roster link — see mapDshSession. A session
      // created here can spawn children immediately, so the row it returns has
      // to carry it too or those children render flat until the next discovery.
      nativeId: created.sessionId,
      title: title || landing.title || '',
      ...(registered ? { projectName: registered.title } : {}),
      ...(landing.cwd === undefined ? {} : { cwd: landing.cwd }),
      status: 'idle',
      attachMode: 'live',
      launchSurface: 'app',
      ...(created.agentPreset ? { currentAgent: created.agentPreset } : {}),
      ...(currentModel ? { model: currentModel.modelID, currentModel } : {}),
    };
  }

  /**
   * Fork is the 0.2 contract's `session/fork`; the legacy 0.1 contract is not
   * offered it. Gated per call on the cached contract fingerprint only: no
   * roster read, because the broker asks this on every agent-list request and
   * the fork itself verifies the host before writing.
   */
  async canForkSession(): Promise<boolean> {
    if (this.installedVersionRefusal() !== undefined) return false;
    return this.usingRemoteHost().catch(() => false);
  }

  /**
   * Fork a session at its latest completed turn, through the app's existing
   * fork action.
   *
   * The host's fork takes an exact event seq or nothing, and cosyncing's
   * message identities are native MESSAGE ids, not seqs, so a fork from a
   * chosen message is refused rather than silently moved to the latest turn.
   * A subagent child is refused too: its parent's run is its only writer, the
   * same rule the broker's fork route applies to every agent-owned session.
   */
  async forkSession(sessionId: string, opts: { messageId?: string | null } = {}): Promise<SessionInfo> {
    // Permanent refusals are typed, so the broker's fork route answers them with
    // their reason instead of a retry-inviting "fork failed".
    if (opts.messageId) {
      throw new NativeSessionUnresumableError('DeepSeek Harness forks a session at its latest completed turn; forking from a chosen message is not available.');
    }
    this.assertInstalledVersionAccepted();
    if (!(await this.usingRemoteHost())) {
      throw new NativeSessionUnresumableError('Forking needs a DeepSeek Harness 0.2 host; the 0.1.0-rc.6 contract has no fork that cosyncing supports.');
    }
    const source = (await this.discoverSessions()).find((session) => session.id === sessionId);
    if (source?.origin === 'subagent') {
      throw new AgentOwnedSessionError('A DeepSeek Harness subagent session cannot be forked; it is run by its parent agent.', 'fork');
    }
    await this.requireVerifiedHost();
    let forked: { sessionId: string };
    try {
      forked = await this.remote().forkSession(sessionId);
    } catch (error) {
      if (error instanceof DshDriveError && error.code === 'session/not-found') {
        throw new SessionNotFoundError('The DeepSeek Harness host does not list this session.');
      }
      // Captured on both 0.2 builds: a session with no completed turn has nothing to fork yet.
      if (error instanceof DshDriveError && error.code === 'session/fork-unavailable') {
        throw new NativeSessionUnresumableError(error.message);
      }
      throw error;
    }
    // The session exists from here on, so a roster read that has not caught up
    // degrades to a minimal row rather than reporting a fork failure.
    const landed = (await this.discoverSessions().catch(() => [] as SessionInfo[]))
      .find((session) => session.id === forked.sessionId);
    return landed ?? {
      id: forked.sessionId,
      tool: this.id,
      nativeId: forked.sessionId,
      title: '',
      ...(source?.cwd ? { cwd: source.cwd } : {}),
      status: 'idle',
      attachMode: 'live',
      launchSurface: 'app',
    };
  }

  async renameSession(sessionId: string, title: string | null): Promise<void> {
    // A cleared override is a broker-side concept; dsh stores one durable title,
    // so there is nothing native to write back for null.
    if (title === null) return;
    await this.requireVerifiedHost();
    if (await this.usingRemoteHost()) {
      await this.remote().renameSession(sessionId, title);
      return;
    }
    await new DshDriver(this.rpc()).rename(sessionId, title);
  }

  private async workspaces(): Promise<Array<{ workspaceId: string; path: string; title: string }>> {
    if (await this.usingRemoteHost()) {
      // `workspace/follow` needs a carrier, and `verify()` is the one call that
      // authenticates AND opens it. Skipping it here would either read against a
      // link that was never started (an empty registry, and a create refusal that
      // blames the operator's own workspaces) or open a doomed socket to a host
      // that has not issued a cookie.
      const verified = await this.remote().verify();
      if (!verified.ok) return [];
      const outcome = await this.remote().workspaces();
      if (!outcome.ok) return [];
      const remoteWorkspaces: Array<{ workspaceId: string; path: string; title: string }> = [];
      for (const raw of outcome.value.items) {
        const workspace = (raw ?? {}) as DshWorkspaceSummary;
        const workspaceId = typeof workspace.workspaceId === 'string' ? workspace.workspaceId : '';
        const path = typeof workspace.path === 'string' ? workspace.path : '';
        if (!workspaceId || !path) continue;
        remoteWorkspaces.push({
          workspaceId,
          path,
          title: typeof workspace.title === 'string' && workspace.title ? workspace.title : path,
        });
      }
      return remoteWorkspaces;
    }
    // A workspace registry is host state, not session state, so it outlives an
    // epoch the same way the liveness probe does.
    const outcome = await this.rpc().call<{ items?: unknown }>('workspace.list', {}, {
      generationLoss: 'host-scoped',
    });
    if (!outcome.ok) return [];
    const items = Array.isArray(outcome.value?.items) ? outcome.value.items : [];
    const workspaces: Array<{ workspaceId: string; path: string; title: string }> = [];
    for (const raw of items) {
      const workspace = (raw ?? {}) as DshWorkspaceSummary;
      const workspaceId = typeof workspace.workspaceId === 'string' ? workspace.workspaceId : '';
      const path = typeof workspace.path === 'string' ? workspace.path : '';
      if (!workspaceId || !path) continue;
      workspaces.push({
        workspaceId,
        path,
        title: typeof workspace.title === 'string' && workspace.title ? workspace.title : path,
      });
    }
    return workspaces;
  }
}
