/**
 * Pi engine — integrationKind 'jsonrpc-stdio', dialect-parameterized.
 *
 * Pi (pi.dev) has no persistent daemon, so for MVP we attach by spawning
 * `pi --mode rpc --session <file>` (resume-under-broker): the broker owns the
 * process and fully drives it; the saved conversation is replayed via
 * `get_messages`. True multi-client live attach via a Pi extension is a later
 * upgrade (docs/protocol/adapter-support.md).
 *
 * Discovery: <agentDir>/sessions/<encoded-cwd>/<iso>_<uuid>.jsonl by default, or a custom
 * session root when the dialect's sessions-root env overrides are explicitly set.
 * Protocol: strict JSONL over stdin/stdout, as specified by `rpc.md` in the
 * upstream Pi source distribution's documentation directory.
 *
 * This package is the dialect-neutral engine shared by the pi adapter and any pi-compatible
 * fork's adapter: each adapter package binds it to a resolved dialect runtime (dialect.ts) plus
 * its own readiness gate, doctor diagnostics, and embedded bridge asset. `PiAdapter` itself lives
 * in the pi adapter package; only `PiEngineAdapter` and the dialect helpers live here.
 */
import { SessionTitleCache, sessionPromptPreview, isSessionInstruction } from '@cosyncing/adapter-api';

import { homedir } from 'node:os';
import { isOwnershipConflictError } from '@cosyncing/adapter-api';
import { assertNoPiNativeOwner } from './native-presence.ts';
import { parsePiFormDialog, piFormAnswer, piFormQuestions, type PiFormDialog } from './form-dialog.ts';
import {
  normalizePiThinkingLevel,
  piOffersAutoThinking,
  piThinkingCatalog,
  piThinkingEfforts,
  piThinkingSelector,
  type PiThinkingCatalog,
} from './thinking-levels.ts';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  mkdirSync,
  writeFileSync,
  watch,
  type FSWatcher,
} from 'node:fs';
import { join, basename, dirname, extname, isAbsolute, resolve } from 'node:path';
import {
  createJsonlSplitter,
  PRODUCT_IDENTITY,
  SessionCreateTemporarilyUnavailableError,
  summarizeDiff,
  splitUnifiedDiffFiles,
  type AgentBackend,
  type AgentCapabilities,
  type AgentMessage,
  type AgentMessageHandler,
  type AgentSetupDiagnosis,
  type AttachMode,
  type CommandInput,
  type FileChange,
  type CommandResult,
  type FileInput,
  type HistorySourceIdentity,
  type ModelOption,
  type PermissionDecision,
  type PromptInput,
  type SessionConnection,
  type SessionControlState,
  type SessionDiscoveryOptions,
  type SessionInfo,
  type SlashCommand,
  type ToolCommandState,
  type ToolDisplayClass,
  type ToolSearchGroup,
  type ToolSemantic,
  type SetupDiagnosisContext,
  type Unsubscribe,
  boundToolSemantic,
  boundedStream,
  bunSpawnResolvedInvocation,
  commandSemantic,
  ControlRefusedError,
  containedStorePath,
  NativeSessionRenameUnsupportedError,
  NativeSessionUnresumableError,
  fileReadSemantic,
  openRegularFileSync,
  readRegularFileSync,
  resolveInvocation,
  SessionNotFoundError,
  terminateHostProcessTree,
  searchGroup,
  searchSemantic,
  webSemantic,
} from '@cosyncing/adapter-api';
import {
  PI_DIALECT,
  type PiDialect,
  type PiEngineReadiness,
  type PiDialectRuntime,
} from './dialect.ts';

const CAPS: AgentCapabilities = {
  integrationKind: 'jsonrpc-stdio',
  attachModes: ['observe', 'resume', 'live'],
  supportsObserve: true,
  supportsResume: true,
  supportsLiveAttach: true, // per-session active only when the dialect's bridge extension has hello'd
  supportsCrossClientDriveSharing: true,
  supportsNativeArtifact: false,
  supportsNativeFileInput: true, // images in prompt
  supportsModelSwitch: true,
  permissionGranularity: 'per-tool',
};

export interface PiAdapterOptions {
  /** Broker URL the in-session bridge extension should call back to. */
  brokerUrl?: string;
  /** Packaged setup wrote the owner-only scoped integration file, so terminal commands need no URL env. */
  bridgeUsesIntegrationFile?: boolean;
  /**
   * Told once the auto-install has CREATED the bridge file, with its path and the digest of the bytes
   * written. The broker records the ownership receipt setup would have written, so a bridge this engine
   * created is one a later build can prove it owns and refresh. Never told about a file that was already
   * there. A throw is ignored: the receipt is bookkeeping, and the bridge is installed either way.
   */
  onBridgeInstalled?: (installed: { path: string; sha256: string }) => void;
}

export interface PiBridgeAssetInspection {
  status: 'missing' | 'owned' | 'legacy-marker' | 'unowned' | 'unsafe' | 'unreadable';
  expectedSha256: string;
  actualSha256?: string;
  path: string;
  requiresConfirmation: boolean;
}

interface PiBridgePathInspection {
  status: 'missing' | 'safe' | 'unsafe' | 'unreadable';
  stat?: ReturnType<typeof lstatSync>;
}

/** Inspect every path component without following symlinks or opening a non-regular leaf. */
function inspectPiBridgePath(path: string): PiBridgePathInspection {
  const absolute = resolve(path);
  const components: string[] = [];
  let cursor = absolute;
  while (true) {
    components.push(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  components.reverse();

  try {
    for (const component of components) {
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(component);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
        throw error;
      }
      if (stat.isSymbolicLink()) return { status: 'unsafe' };
      if (component === absolute) {
        return stat.isFile() ? { status: 'safe', stat } : { status: 'unsafe' };
      }
      if (!stat.isDirectory()) return { status: 'unsafe' };
    }
    return { status: 'missing' };
  } catch {
    return { status: 'unreadable' };
  }
}

/** Exact current content proves ownership; exact known legacy content may be offered for confirmed migration. */
export function inspectDialectBridgeAsset(rt: PiDialectRuntime, agentDir = rt.agentDir): PiBridgeAssetInspection {
  const path = join(agentDir, 'extensions', 'cosyncing-bridge', 'index.ts');
  const expected = rt.bridgeAsset;
  const preflight = inspectPiBridgePath(path);
  if (preflight.status === 'missing') {
    return { status: 'missing', expectedSha256: expected.sha256, path, requiresConfirmation: false };
  }
  if (preflight.status === 'unsafe') {
    return { status: 'unsafe', expectedSha256: expected.sha256, path, requiresConfirmation: true };
  }
  if (preflight.status === 'unreadable' || !preflight.stat) {
    return { status: 'unreadable', expectedSha256: expected.sha256, path, requiresConfirmation: true };
  }

  let fd: number | undefined;
  try {
    // O_NONBLOCK prevents a raced-in FIFO/device from blocking open. O_NOFOLLOW rejects a raced-in leaf symlink.
    fd = openSync(resolve(path), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const opened = fstatSync(fd);
    if (!opened.isFile()) {
      return { status: 'unsafe', expectedSha256: expected.sha256, path, requiresConfirmation: true };
    }
    const rechecked = inspectPiBridgePath(path);
    if (rechecked.status === 'unsafe') {
      return { status: 'unsafe', expectedSha256: expected.sha256, path, requiresConfirmation: true };
    }
    if (rechecked.status !== 'safe' || !rechecked.stat
        || opened.dev !== rechecked.stat.dev || opened.ino !== rechecked.stat.ino) {
      return { status: 'unreadable', expectedSha256: expected.sha256, path, requiresConfirmation: true };
    }
    const content = readFileSync(fd, 'utf8');
    const actualSha256 = createHash('sha256').update(content).digest('hex');
    if (actualSha256 === expected.sha256) {
      return { status: 'owned', expectedSha256: expected.sha256, actualSha256, path, requiresConfirmation: false };
    }
    return {
      // A copied marker, an edited legacy bridge, or any other content is unowned. Setup/repair may replace
      // only the complete preceding packaged source after a separate operator confirmation.
      status: expected.legacySource !== undefined && content === expected.legacySource ? 'legacy-marker' : 'unowned',
      expectedSha256: expected.sha256,
      actualSha256,
      path,
      requiresConfirmation: true,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      return { status: 'unsafe', expectedSha256: expected.sha256, path, requiresConfirmation: true };
    }
    return { status: 'unreadable', expectedSha256: expected.sha256, path, requiresConfirmation: true };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* inspection remains fail-closed */ }
    }
  }
}

/** `extension_ui_request` methods Pi fires fire-and-forget (no response awaited) — must NOT be treated
 *  as blocking dialogs (replying is needless wire noise). The blocking ones (confirm/select/input/
 *  editor) are handled explicitly; only a genuinely-unknown method is cancelled as the anti-hang guard. */
const FIRE_AND_FORGET_UI = new Set(['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text']);
/** The running status detail while an omp run has yielded to background work it will wake for. */
const PI_AWAITING_ASYNC_WORK_DETAIL = 'Waiting for background work…';

/** A dialog the runtime waits on: its method, a select's options, a form's fields, and whether the
 *  run that was streaming when it arrived owns it. */
type PiPendingUi = { method: string; options?: string[]; form?: PiFormDialog; duringRun: boolean };

const enc = (s: string): string => Buffer.from(s, 'utf8').toString('base64url');
const dec = (s: string): string => Buffer.from(s, 'base64url').toString('utf8');
function canonicalSessionFile(file: string): string {
  const resolved = resolve(file);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}
const sessionIdForFile = (file: string): string => enc(canonicalSessionFile(file));

/**
 * The session file a row id names. Only a `.jsonl` inside the dialect's session store, with every
 * symlink and `..` resolved, is a session: discovery lists nothing else, so any other id is refused
 * as not found before a file is opened. A FIFO, socket, device or directory under a session name is
 * no session either: discovery never lists one, and opening a FIFO would block the broker. A missing
 * file inside the store keeps its old answer (an Observe of nothing yet).
 */
function sessionFileOf(rt: PiDialectRuntime, sessionId: string): string {
  const displayName = rt.dialect.displayName;
  const decoded = dec(sessionId);
  if (!decoded.endsWith('.jsonl') || !containedStorePath([rt.sessionsRoot], decoded, { allowMissing: true })) {
    throw new SessionNotFoundError(`This ${displayName} session id does not name a session in its session store.`);
  }
  const path = canonicalSessionFile(decoded);
  const st = statSafe(path);
  if (st && !st.isFile()) throw new SessionNotFoundError(`This ${displayName} session id does not name a session file.`);
  return path;
}

/** `--workspace-tester-Projects-x--` → `/workspace/tester/Projects/x` (best-effort; dashes are lossy). */
function decodeCwdDir(dir: string): string | undefined {
  const m = dir.replace(/^--/, '').replace(/--$/, '');
  const guess = '/' + m.replace(/-/g, '/');
  return existsSync(guess) ? guess : undefined;
}

/**
 * The dialect-parameterized Pi engine adapter. Carries every AgentBackend hook EXCEPT
 * forkSession/cloneSession — a dialect without RPC lifecycle commands omits those hooks so
 * the broker derives canFork/canClone=false from hook presence.
 */
export class PiEngineAdapter implements AgentBackend {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities = CAPS;
  /** Native transcript export is HTML via RPC `export_html` (read generically by the broker R2 gate). */
  readonly transcriptExportFormat = 'html' as const;
  protected readonly rt: PiDialectRuntime;
  protected readonly brokerUrl: string;
  protected readonly bridgeUsesIntegrationFile: boolean;
  private readonly onBridgeInstalled: PiAdapterOptions['onBridgeInstalled'];
  /** Runs the bridge auto-install at most once per adapter instance (historically per broker). */
  private bridgeEnsured = false;
  /** Per session file: the echo keys of upstream Pi Drive prompts. Held here, not by a connection,
   *  so a later Drive connection on the same session keeps keying those prompts as their echoes. */
  private readonly userEchoRegistries = new Map<string, PiUserEchoRegistry>();

  constructor(rt: PiDialectRuntime, opts: PiAdapterOptions = {}) {
    this.rt = rt;
    this.id = rt.dialect.toolId;
    this.displayName = rt.dialect.displayName;
    this.brokerUrl = (opts.brokerUrl ?? process.env.COSYNCING_BROKER ?? 'http://127.0.0.1:7734').replace(/\/$/, '');
    this.bridgeUsesIntegrationFile = opts.bridgeUsesIntegrationFile === true;
    this.onBridgeInstalled = opts.onBridgeInstalled;
  }

  private terminalSyncCommand(file: string, executable: string | null): string {
    return piTerminalSyncCommand(this.rt, executable, file, this.brokerUrl, this.bridgeUsesIntegrationFile);
  }

  private ensureBridgeExtension(readiness: PiEngineReadiness): void {
    if (this.bridgeEnsured) return;
    // Keep readable stores observable, but never install executable integration code into an
    // unverified mutable runtime.
    if (!readiness.ready) return;
    this.bridgeEnsured = true;
    ensurePiBridgeExtension(this.rt, readiness, this.onBridgeInstalled);
  }

  private async sessionAccessBlock(): Promise<PiEngineReadiness | undefined> {
    const readiness = await this.rt.hooks.readiness();
    return !readiness.ready && readiness.blocksSessionAccess ? readiness : undefined;
  }

  private async assertSessionAccess(): Promise<void> {
    const blocked = await this.sessionAccessBlock();
    if (blocked) throw new Error(blocked.message);
  }

  async isAvailable(): Promise<boolean> {
    if (await this.sessionAccessBlock()) return false;
    return existsSync(this.rt.sessionsRoot) || (await resolveBin(this.rt)) !== null;
  }

  async diagnoseSetup(context: SetupDiagnosisContext): Promise<AgentSetupDiagnosis> {
    return this.rt.hooks.diagnose(context, (agentDir) => inspectDialectBridgeAsset(this.rt, agentDir));
  }

  /** The resolve the dialect's readiness gate starts from (its override variable, else its bare
   *  name on PATH); never a launch. Answered fresh, while readiness is held for the process. */
  isInstalled(): boolean {
    const { bin, binEnvOverride } = this.rt.dialect;
    return resolveInvocation(process.env[binEnvOverride]?.trim() || bin, { env: process.env }) !== undefined;
  }

  async canCreateSession(): Promise<boolean> {
    return (await this.rt.hooks.readiness()).ready;
  }

  async canRenameNative(): Promise<boolean> {
    return (await this.rt.hooks.readiness()).ready;
  }

  async prepareCreateSession(): Promise<void> {
    const readiness = await this.rt.hooks.readiness();
    if (readiness.ready) return;
    throw new SessionCreateTemporarilyUnavailableError(
      readiness.message,
      readiness.detailCode,
    );
  }

  async listModels(): Promise<ModelOption[]> {
    await this.prepareCreateSession();
    const response = await createPiSessionViaRpc(this.rt, homedir(), {
      catalogOnly: true,
    });
    return (response.models ?? [])
      .slice(0, PI_MAX_MODEL_OPTIONS)
      .map((model) => piModelOption(model, response.thinkingLevel, response.thinkingCatalog))
      .filter((model): model is ModelOption => !!model);
  }

  async createSession(opts: {
    directory?: string;
    title?: string;
    model?: PromptInput['model'];
  } = {}): Promise<SessionInfo> {
    await this.prepareCreateSession();
    const cwd = opts.directory?.trim() || homedir();
    if (!statSafe(cwd)?.isDirectory()) throw new Error(`${this.rt.dialect.displayName} createSession directory does not exist: ${cwd}`);

    const title = opts.title?.trim() || undefined;
    const state = await createPiSessionViaRpc(this.rt, cwd, {
      title,
      model: opts.model,
    });
    const file = typeof state.sessionFile === 'string' && state.sessionFile ? state.sessionFile : undefined;
    if (!file) throw new Error(`${this.rt.dialect.displayName} get_state did not return a durable session file after create.`);
    materializePiSessionFile(
      this.rt,
      file,
      cwd,
      String(state.sessionId ?? ''),
      title,
      state,
    );
    const st = statSafe(file);
    const actualCwd = readSessionCwd(file) ?? cwd;
    const naming = await readSessionNaming(this.rt, file);
    const name = title ?? naming.title;
    const sessionId = String(state.sessionId ?? '').trim();
    const currentModel = piCurrentModelFromNative(state.model, piThinkingSelector(state));
    return {
      id: sessionIdForFile(file),
      ...(sessionId ? { nativeId: sessionId } : {}),
      tool: this.id,
      title: name ?? '',
      titlePending: title ? undefined : naming.titlePending || undefined,
      cwd: actualCwd,
      status: 'idle',
      attachMode: 'observe',
      currentModel,
      model: state.model?.name ? String(state.model.name) : state.model?.id ? String(state.model.id) : undefined,
      createdAt: st?.birthtimeMs || st?.ctimeMs,
      updatedAt: naming.activityAt ?? st?.mtimeMs,
      control: piControlState(this.rt.dialect, {
        canDrive: true,
        driveState: 'observing',
        terminalSyncActive: false,
        terminalSyncCommand: this.terminalSyncCommand(file, await resolveBin(this.rt)),
        extensionInstalled: piBridgeExtensionInstalled(this.rt),
      }),
    };
  }

  async discoverSessions(options?: SessionDiscoveryOptions): Promise<SessionInfo[]> {
    const readiness = await this.rt.hooks.readiness();
    if (!readiness.ready && readiness.blocksSessionAccess) return [];
    if (!existsSync(this.rt.sessionsRoot)) return [];
    this.ensureBridgeExtension(readiness); // sync-on-by-default: bundled bridge auto-installed/refreshed once
    // Every row of one sweep answers Drive from the same readiness.
    const driveBin = readyExecutable(readiness);
    const out: SessionInfo[] = [];
    let decodedFiles = 0;
    for (const discovered of await piSessionFiles(this.rt.sessionsRoot, options?.signal)) {
      // Each row performs several bounded synchronous head/tail reads and JSON
      // parses. Pi and OMP share this engine, so hundreds of rows otherwise
      // become one uninterrupted broker task. Yield on work count (not bytes):
      // four small files can cost more CPU than one large bounded tail.
      if (++decodedFiles % 8 === 0) await discoveryEventLoopTurn(options?.signal);
      const full = discovered.file;
      const st = statSafe(full);
      if (!st) continue;
      if (
        options?.updatedAfter !== undefined &&
        st.mtimeMs < options.updatedAfter
      ) {
        continue;
      }
      options?.onWork?.({ kind: 'decode-file', source: full });
      const cwd = readSessionCwd(full) ?? decodeCwdDir(baseDir(full)); // authoritative cwd from the file
      const surface = readSessionSurface(this.rt, full);
      const nativeId = readSessionNativeId(full);
      const isSubagent = discovered.parentFile !== undefined;
      const parentThreadId = discovered.parentFile
        ? readSessionNativeId(discovered.parentFile)
        : undefined;
      const naming = await readSessionNaming(this.rt, full, options?.signal);
      out.push({
        id: sessionIdForFile(full),
        ...(nativeId ? { nativeId } : {}),
        ...(parentThreadId ? { origin: 'subagent' as const, parentThreadId } : {}),
        tool: this.id,
        title: naming.title,
        titlePending: naming.titlePending || undefined,
        cwd,
        // Pi has no live process to observe yet (resume-under-broker), so we can't know
        // working/needs-input from discovery — everything is 'idle' (available). Real-time
        // status arrives with the Pi extension bridge (Pi round). See the live-idle-status log.
        status: 'idle',
        attachMode: 'observe',
        model: surface.model,
        currentModel: surface.currentModel,
        control: piControlState(this.rt.dialect, {
          canDrive: !isSubagent && driveBin !== null,
          driveState: 'observing',
          terminalSyncActive: false,
          terminalSyncCommand: this.terminalSyncCommand(full, driveBin),
          extensionInstalled: piBridgeExtensionInstalled(this.rt),
          agentOwned: isSubagent,
          mutableRuntimeReady: readiness.ready,
          runtimeUnavailableReason: readiness.message,
        }),
        updatedAt: naming.activityAt ?? st.mtimeMs,
      });
    }
    return out;
  }

  async attach(sessionId: string, mode: AttachMode = 'observe'): Promise<SessionConnection> {
    await this.assertSessionAccess();
    const readiness = await this.rt.hooks.readiness();
    const path = sessionFileOf(this.rt, sessionId);
    const parentFile = piParentSessionFile(path);
    const parentThreadId = parentFile
      ? readSessionNativeId(parentFile)
      : undefined;
    const isSubagent = parentFile !== undefined;
    if (isSubagent && mode !== 'observe') {
      throw new Error(`${this.rt.dialect.displayName} subagent sessions are owned by their parent and can only be observed.`);
    }
    const cwd = readSessionCwd(path) ?? decodeCwdDir(baseDir(path)); // authoritative cwd from the file
    const driveBin = readyExecutable(readiness);
    const canDrive = !isSubagent && driveBin !== null;
    const surface = readSessionSurface(this.rt, path);
    const nativeId = readSessionNativeId(path);
    if (mode === 'live') {
      throw new Error(`${this.rt.dialect.displayName} true sync is not active for this session. Start the ${this.rt.dialect.displayName} bridge extension in the terminal session, then refresh.`);
    }
    const naming = await readSessionNaming(this.rt, path);
    const info: SessionInfo = {
      id: sessionId,
      ...(nativeId ? { nativeId } : {}),
      ...(isSubagent ? { origin: 'subagent' as const, ...(parentThreadId ? { parentThreadId } : {}) } : {}),
      tool: this.id,
      title: naming.title,
      titlePending: naming.titlePending || undefined,
      cwd,
      status: 'idle',
      attachMode: mode === 'resume' ? 'resume' : 'observe',
      model: surface.model,
      currentModel: surface.currentModel,
      updatedAt: naming.activityAt ?? statSafe(path)?.mtimeMs,
      control: piControlState(this.rt.dialect, {
        canDrive,
        driveState: mode === 'resume' ? 'driving' : 'observing',
        terminalSyncActive: false,
        terminalSyncCommand: this.terminalSyncCommand(path, driveBin),
        extensionInstalled: piBridgeExtensionInstalled(this.rt),
        agentOwned: isSubagent,
        mutableRuntimeReady: readiness.ready,
        runtimeUnavailableReason: readiness.message,
      }),
    };
    if (mode !== 'resume') {
      // Upstream Pi only: a Drive connection's prompts are keyed by the echo it sent live, and a
      // fresh reader must give them the same key. Looked up, never created: an Observe of a session
      // nobody drives must not evict a driven one's correlations.
      return new PiObserveConnection(this.rt, path, cwd, info, () => this.userEchoRegistries.get(path));
    }
    if (!canDrive) {
      throw new Error(readiness.ready
        ? `${this.rt.dialect.displayName} CLI is not available on PATH, so ${PRODUCT_IDENTITY.productName} cannot Drive this session.`
        : readiness.message);
    }
    const writeRefusal = await this.rt.hooks.nativeWriteRefusal?.(path);
    if (writeRefusal) throw new NativeSessionUnresumableError(writeRefusal);
    const conn = new PiConnection(this.rt, path, cwd, info, this.userEchoRegistry(path));
    await conn.start();
    return conn;
  }

  /** OMP persists each Drive prompt's correlation in its own entry; only upstream Pi needs one. */
  private userEchoRegistry(path: string): PiUserEchoRegistry | undefined {
    if (this.rt.dialect.toolId === 'omp') return undefined;
    let registry = this.userEchoRegistries.get(path);
    if (!registry) {
      registry = new PiUserEchoRegistry();
      this.userEchoRegistries.set(path, registry);
      // Bounded: the oldest session's prompts fall back to entry-id keys on its next attach.
      while (this.userEchoRegistries.size > PI_USER_ECHO_SESSIONS) {
        const oldest = this.userEchoRegistries.keys().next().value;
        if (oldest === undefined) break;
        this.userEchoRegistries.delete(oldest);
      }
    } else {
      this.userEchoRegistries.delete(path);
      this.userEchoRegistries.set(path, registry);
    }
    return registry;
  }

  async resolveSessionTitle(sessionId: string): Promise<string | undefined> {
    await this.assertSessionAccess();
    return readSessionTitle(this.rt, sessionFileOf(this.rt, sessionId));
  }

  async renameSession(sessionId: string, title: string | null): Promise<SessionInfo> {
    await this.assertSessionAccess();
    const readiness = await this.rt.hooks.readiness();
    if (!readiness.ready) throw new Error(readiness.message);
    const path = sessionFileOf(this.rt, sessionId);
    if (piParentSessionFile(path)) {
      throw new Error(`${this.rt.dialect.displayName} subagent sessions are owned by their parent and cannot be renamed independently.`);
    }
    // The broker keeps the name as its own alias instead.
    const writeRefusal = await this.rt.hooks.nativeWriteRefusal?.(path);
    if (writeRefusal) throw new NativeSessionRenameUnsupportedError(writeRefusal);
    const cwd = readSessionCwd(path) ?? decodeCwdDir(baseDir(path));
    const requested = title == null ? '' : Array.from(title.trim()).slice(0, 160).join('');
    const state = await renamePiSessionViaRpc(this.rt, path, requested);
    const st = statSafe(path);
    const nativeId = readSessionNativeId(path);
    const currentModel = piCurrentModelFromNative(state.model, piThinkingSelector(state));
    const naming = await readSessionNaming(this.rt, path);
    const nativeTitle =
      (typeof state.sessionName === 'string' && state.sessionName.trim()) ||
      (requested || undefined) ||
      naming.title;
    const driveBin = await resolveBin(this.rt);
    return {
      id: sessionIdForFile(path),
      ...(nativeId ? { nativeId } : {}),
      tool: this.id,
      title: nativeTitle,
      titlePending: requested ? undefined : naming.titlePending || undefined,
      cwd,
      status: 'idle',
      attachMode: 'observe',
      currentModel,
      model: state.model?.name ? String(state.model.name) : state.model?.id ? String(state.model.id) : undefined,
      createdAt: st?.birthtimeMs || st?.ctimeMs,
      updatedAt: naming.activityAt ?? st?.mtimeMs,
      control: piControlState(this.rt.dialect, {
        canDrive: driveBin !== null,
        driveState: 'observing',
        terminalSyncActive: false,
        terminalSyncCommand: this.terminalSyncCommand(path, driveBin),
        extensionInstalled: piBridgeExtensionInstalled(this.rt),
      }),
    };
  }

  /**
   * Gated R2 transcript export (Slice 6). The ADAPTER generates a contained output path INSIDE the
   * broker-owned temp dir (a client-supplied path is schema-rejected upstream), calls RPC `export_html`
   * with that path, and realpath-verifies that Pi wrote exactly that contained file — a returned
   * outside/symlinked path is a security failure (rule 8). The broker then runs the mandatory
   * redaction pass and serves the HTML strictly as an export-attachment (never inline-rendered).
   */
  async exportTranscript(
    sessionId: string,
    opts: { tempDir: string; maxBytes: number; timeoutMs: number },
  ): Promise<{ path: string; format: 'html' }> {
    await this.assertSessionAccess();
    const sessionFile = sessionFileOf(this.rt, sessionId);
    const outputPath = join(opts.tempDir, 'export.html');
    const returned = await runPiExportHtmlRpc(this.rt, sessionFile, outputPath, opts.timeoutMs);
    // Verify Pi wrote exactly our contained path — realpath both and compare (rule 8).
    let wantReal: string;
    try {
      wantReal = realpathSync(outputPath);
    } catch {
      throw new Error(`${this.rt.dialect.displayName} export_html did not write the requested contained file.`);
    }
    let gotReal: string;
    try {
      gotReal = realpathSync(returned);
    } catch {
      throw new Error(`${this.rt.dialect.displayName} export_html returned a missing path.`);
    }
    if (gotReal !== wantReal) throw new Error(`${this.rt.dialect.displayName} export_html wrote outside the contained temp path.`);
    return { path: outputPath, format: 'html' };
  }
}

/**
 * One fork/clone lifecycle round: resolve the session, run the dialect's lifecycle RPC, and build
 * the child SessionInfo from `get_state`. Only adapters whose runtime has RPC lifecycle commands
 * expose this (pi; omp's fork from 19.1.0) — an adapter subclass wires it to
 * forkSession/cloneSession so the broker derives canFork/canClone from hook presence.
 */
export async function runPiLifecycleAction(
  rt: PiDialectRuntime,
  sessionId: string,
  action: 'fork' | 'clone',
  opts: { messageId?: string | null; brokerUrl: string; bridgeUsesIntegrationFile: boolean },
): Promise<SessionInfo> {
  const path = sessionFileOf(rt, sessionId);
  const writeRefusal = await rt.hooks.nativeWriteRefusal?.(path);
  if (writeRefusal) throw new NativeSessionUnresumableError(writeRefusal);
  const cwd = readSessionCwd(path) ?? decodeCwdDir(baseDir(path));
  const state = await runPiLifecycleRpc(rt, path, action, { messageId: opts.messageId });
  return piSessionInfoFromState(rt, state, path, cwd, rt.dialect.toolId, opts.brokerUrl, opts.bridgeUsesIntegrationFile, action);
}

type PiRpcSessionState = {
  sessionFile?: string;
  sessionId?: string;
  sessionName?: string;
  model?: { provider?: string; id?: string; name?: string };
  thinkingLevel?: string;
  /** omp: `auto` while auto mode picks the effort `thinkingLevel` names. */
  configuredThinkingLevel?: string;
  /** omp: the current model's selectors, `auto` among them. */
  thinkingLevels?: unknown;
  models?: any[];
  /** A catalog read: what the agent said about the current model's thinking levels. */
  thinkingCatalog?: PiThinkingCatalog;
};

interface PiCreateRpcOptions {
  title?: string;
  model?: PromptInput['model'];
  catalogOnly?: boolean;
}

export const PI_MAX_MODEL_OPTIONS = 256;

async function createPiSessionViaRpc(
  rt: PiDialectRuntime,
  cwd: string,
  options: PiCreateRpcOptions = {},
): Promise<PiRpcSessionState> {
  const bin = await resolveBin(rt);
  if (!bin) throw new Error(`${rt.dialect.displayName} CLI is not available on PATH; cannot create a ${rt.dialect.displayName} session.`);
  const args = ['--mode', 'rpc'];
  // piProcessEnv already sets PI_CODING_AGENT_SESSION_DIR to this override, and only to it.
  const env = piProcessEnv(rt, { COSYNCING_NO_BRIDGE: '1' });
  if (rt.sessionsRootOverride) args.push('--session-dir', rt.sessionsRootOverride);
  // Before the process exists: a session file born before this instant is not the one it creates.
  const startedAt = Date.now();
  const proc = await spawnPi(rt.dialect, bin, args, {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    cwd,
    // Keep creation broker-owned and dormant. Do NOT force PI_CODING_AGENT_SESSION_DIR in the normal
    // default case: Pi treats a supplied sessionDir as the final file directory, so forcing
    // ~/.pi/agent/sessions created root-level JSONL files that the terminal TUI's /resume could not
    // find. Only pass a custom session dir when the broker/user explicitly configured one.
    env,
  });
  let reqId = 0;
  let stderr = '';
  const pending = new Map<string, (resp: any) => void>();
  const pendingTypes = new Map<string, string>();
  const split = createJsonlSplitter((line) => {
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    const id = obj?.type === 'response' && obj.id && pending.has(obj.id)
      ? String(obj.id)
      : piUnansweredProbeRefusal(obj, pendingTypes);
    if (id) {
      pending.get(id)?.(obj);
      pending.delete(id);
      pendingTypes.delete(id);
    }
  });
  const stdoutPump = (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        split(decoder.decode(value, { stream: true }));
      }
    } catch {
      /* process ended */
    }
  })();
  const stderrPump = (async () => {
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        stderr += decoder.decode(value, { stream: true });
      }
    } catch {
      /* process ended */
    }
  })();
  const rpc = (cmd: Record<string, unknown>, timeoutMs = 15000): Promise<any> => {
    const id = `create-${++reqId}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingTypes.delete(id);
        if (pending.delete(id)) resolve({ success: false, timeout: true, error: `${rt.dialect.displayName} RPC ${cmd.type} timed out` });
      }, timeoutMs);
      pendingTypes.set(id, String(cmd.type));
      pending.set(id, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
      try {
        proc.stdin.write(JSON.stringify({ id, ...cmd }) + '\n');
        proc.stdin.flush();
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ success: false, error: String(err) });
      }
    });
  };
  try {
    if (options.catalogOnly) {
      const catalog = await rpc({ type: 'get_available_models' }, 20000);
      if (catalog?.success !== true) {
        throw new Error(
          catalog?.error ?? `${rt.dialect.displayName} get_available_models failed.`,
        );
      }
      // This zero-turn process uses the same configured initial thinking level as a subsequent
      // create. Carry that native default with the catalog instead of making the client guess.
      const state = await rpc({ type: 'get_state' }, 15000);
      const native = state?.success === true ? state.data : undefined;
      return {
        models: Array.isArray(catalog?.data?.models)
          ? catalog.data.models.slice(0, PI_MAX_MODEL_OPTIONS)
          : [],
        thinkingLevel: piThinkingSelector(native),
        thinkingCatalog: piThinkingCatalog(native, native ? await piAdvertisedLevels(native, rpc) : undefined),
      };
    }
    let stateResp = await rpc({ type: 'get_state' }, 20000);
    if (stateResp?.success !== true) throw new Error(stateResp?.error ?? `${rt.dialect.displayName} get_state failed during create.`);
    // Refused before anything below can write into it: the model and name commands, and the
    // materialization createSession performs once this returns.
    const answeredFile = stateResp.data?.sessionFile;
    if (typeof answeredFile === 'string' && answeredFile
        && piCreateAnsweredExistingSession(answeredFile, startedAt, stateResp.data?.sessionId)) {
      throw new Error(`${rt.dialect.displayName} answered with a session that already exists in its session store, so it was not created.`);
    }
    if (options.model) {
      const modelResp = await rpc(
        {
          type: 'set_model',
          provider: options.model.providerID,
          modelId: options.model.modelID,
        },
        15000,
      );
      if (modelResp?.success !== true) {
        throw new Error(modelResp?.error ?? `${rt.dialect.displayName} set_model failed during create.`);
      }
      const effort = normalizePiThinkingLevel(options.model.reasoningEffort);
      if (effort === 'auto') {
        const selected = await rpc({ type: 'get_state' }, 15000);
        if (!piOffersAutoThinking(selected?.data)) {
          throw new Error(`${rt.dialect.displayName} does not offer the auto thinking level for this model.`);
        }
      }
      if (effort) {
        const effortResp = await rpc(
          { type: 'set_thinking_level', level: effort },
          15000,
        );
        if (effortResp?.success !== true) {
          throw new Error(
            effortResp?.error ?? `${rt.dialect.displayName} set_thinking_level failed during create.`,
          );
        }
      }
      stateResp = await rpc({ type: 'get_state' }, 15000);
      if (stateResp?.success !== true) {
        throw new Error(`${rt.dialect.displayName} get_state failed after selecting the model.`);
      }
    }
    if (options.title) {
      const titleResp = await rpc({ type: 'set_session_name', name: options.title }, 15000);
      if (titleResp?.success !== true) throw new Error(titleResp?.error ?? `${rt.dialect.displayName} set_session_name failed during create.`);
      stateResp = await rpc({ type: 'get_state' }, 15000);
      if (stateResp?.success !== true) throw new Error(stateResp?.error ?? `${rt.dialect.displayName} get_state failed after naming created session.`);
    }
    return stateResp.data ?? {};
  } catch (err) {
    const detail = stderr.trim().split('\n').slice(0, 3).join('\n');
    throw new Error(`${rt.dialect.displayName} createSession failed: ${err instanceof Error ? err.message : String(err)}${detail ? `\n${detail}` : ''}`);
  } finally {
    for (const resolve of pending.values()) resolve({ success: false, error: `${rt.dialect.displayName} createSession process closed.` });
    pending.clear();
    await endPiChild(proc);
    await Promise.race([Promise.allSettled([stdoutPump, stderrPump]), new Promise((r) => setTimeout(r, 1000))]);
  }
}

/** Filesystem clocks are coarse (a scheduler tick, or worse): a file this create wrote can carry a
 *  birth time a little before the instant measured before its process started. */
const PI_CREATE_CLOCK_SLACK_MS = 1_000;
/** More than a fresh session's header and setup entries ever take. */
const PI_CREATE_FRESH_FILE_MAX_BYTES = 64 * 1024;

/**
 * Whether the session file a create's `get_state` names belongs to a session that was already in
 * the store. Pi and omp write a new session's file only once it holds conversation (Pi creates it
 * exclusively), so a create names a path that is absent, or one its own process wrote after it
 * started. A file born before the create, holding conversation, or whose header names another
 * session is an existing one: accepting it would claim that session as app-created and write the
 * create's model and name into it.
 */
function piCreateAnsweredExistingSession(file: string, startedAt: number, sessionId: unknown): boolean {
  const st = lstatSafe(file);
  if (!st) return false;
  if (!st.isFile() || st.size > PI_CREATE_FRESH_FILE_MAX_BYTES) return true;
  const born = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
  if (born < startedAt - PI_CREATE_CLOCK_SLACK_MS) return true;
  let head: string;
  try {
    head = readTextHead(file, PI_CREATE_FRESH_FILE_MAX_BYTES);
  } catch {
    return true;
  }
  for (const line of head.split('\n')) {
    if (!line.trim()) continue;
    let row: any;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row?.type === 'session' && typeof row.id === 'string' && typeof sessionId === 'string' && sessionId && row.id !== sessionId) {
      return true;
    }
    if (row?.type === 'custom_message' || (row?.type === 'message' && row.message?.role !== undefined)) return true;
  }
  return false;
}

async function renamePiSessionViaRpc(rt: PiDialectRuntime, sessionFile: string, title: string): Promise<PiRpcSessionState> {
  const bin = await resolveBin(rt);
  if (!bin) throw new Error(`${rt.dialect.displayName} CLI is not available on PATH; cannot rename a ${rt.dialect.displayName} session.`);
  const proc = await spawnPi(rt.dialect, bin, ['--mode', 'rpc', '--session', sessionFile], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    cwd: readSessionCwd(sessionFile) ?? undefined,
    env: piProcessEnv(rt, { COSYNCING_NO_BRIDGE: '1' }),
  });
  let reqId = 0;
  const pending = new Map<string, (resp: any) => void>();
  const split = createJsonlSplitter((line) => {
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (obj?.type === 'response' && obj.id && pending.has(obj.id)) {
      pending.get(obj.id)!(obj);
      pending.delete(obj.id);
    }
  });
  const stdoutPump = (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        split(decoder.decode(value, { stream: true }));
      }
    } catch {
      /* process ended */
    }
  })();
  const stderrPump = proc.stderr.getReader().read().catch(() => undefined);
  const rpc = (cmd: Record<string, unknown>, timeoutMs = 15000): Promise<any> => {
    const id = `rename-${++reqId}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) resolve({ success: false, timeout: true, error: `${rt.dialect.displayName} RPC ${cmd.type} timed out` });
      }, timeoutMs);
      pending.set(id, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
      try {
        proc.stdin.write(JSON.stringify({ id, ...cmd }) + '\n');
        proc.stdin.flush();
      } catch {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ success: false, error: `${rt.dialect.displayName} RPC write failed` });
      }
    });
  };
  try {
    const titleResp = await rpc({ type: 'set_session_name', name: title }, 15000);
    if (titleResp?.success !== true) throw new Error(`${rt.dialect.displayName} set_session_name failed`);
    const stateResp = await rpc({ type: 'get_state' }, 15000);
    if (stateResp?.success !== true) throw new Error(`${rt.dialect.displayName} get_state failed after rename`);
    return stateResp.data ?? {};
  } catch {
    throw new Error(`${rt.dialect.displayName} rename failed`);
  } finally {
    for (const resolve of pending.values()) resolve({ success: false, error: `${rt.dialect.displayName} rename process closed.` });
    pending.clear();
    await endPiChild(proc);
    await Promise.race([Promise.allSettled([stdoutPump, stderrPump]), new Promise((r) => setTimeout(r, 1000))]);
  }
}

async function runPiLifecycleRpc(
  rt: PiDialectRuntime,
  sessionFile: string,
  action: 'fork' | 'clone',
  opts: { messageId?: string | null } = {},
): Promise<PiRpcSessionState> {
  const bin = await resolveBin(rt);
  if (!bin) throw new Error(`${rt.dialect.displayName} CLI is not available on PATH; cannot ${action} a ${rt.dialect.displayName} session.`);
  const proc = await spawnPi(rt.dialect, bin, ['--mode', 'rpc', '--session', sessionFile], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    cwd: readSessionCwd(sessionFile) ?? undefined,
    env: piProcessEnv(rt, { COSYNCING_NO_BRIDGE: '1' }),
  });
  let reqId = 0;
  const pending = new Map<string, (resp: any) => void>();
  const split = createJsonlSplitter((line) => {
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (obj?.type === 'response' && obj.id && pending.has(obj.id)) {
      pending.get(obj.id)!(obj);
      pending.delete(obj.id);
    }
  });
  const stdoutPump = (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        split(decoder.decode(value, { stream: true }));
      }
    } catch {
      /* process ended */
    }
  })();
  const stderrPump = proc.stderr.getReader().read().catch(() => undefined);
  const rpc = (cmd: Record<string, unknown>, timeoutMs = 15000): Promise<any> => {
    const id = `${action}-${++reqId}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) resolve({ success: false, timeout: true, error: `${rt.dialect.displayName} RPC ${cmd.type} timed out` });
      }, timeoutMs);
      pending.set(id, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
      try {
        proc.stdin.write(JSON.stringify({ id, ...cmd }) + '\n');
        proc.stdin.flush();
      } catch {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ success: false, error: `${rt.dialect.displayName} RPC write failed` });
      }
    });
  };
  try {
    /**
     * Pi's fork RPC takes `entryId`, and it is REQUIRED: `fork(undefined)` throws
     * `Invalid entry ID for forking` before anything is copied. The field was previously sent as
     * `messageId`, which Pi silently ignores, so every fork — with or without a chosen message —
     * was refused on every platform. A native Windows trace is what surfaced it; the adapter's own
     * fixture had modelled the wrong field on both sides and agreed with itself.
     *
     * A BARE fork — no message chosen — has no fork RPC of its own. Pi's `clone` is exactly that
     * operation (it forks at the current leaf), so a bare fork issues it rather than sending an
     * incomplete `fork` Pi can only refuse.
     *
     * omp has no `clone`, and its `fork` without `entryId` copies the whole session (measured on
     * 19.1.0), so there a bare fork is that `fork`. omp keeps the chosen entry in the copy, where Pi
     * forks just before it.
     */
    const forkPoint = action === 'fork' && opts.messageId ? opts.messageId : undefined;
    const cmd: Record<string, unknown> = forkPoint
      ? { type: 'fork', entryId: forkPoint }
      : action === 'fork' && !rt.dialect.lifecycleCommands.clone
        ? { type: 'fork' }
        : { type: 'clone' };
    const actionResp = await rpc(cmd, 15000);
    if (actionResp?.success !== true) throw new Error(piLifecycleFailure(rt.dialect, action, actionResp));
    // `success: true` is not the same as `it happened`: Pi reports an extension-cancelled fork as a
    // successful call carrying `cancelled`. Without this the adapter would read the UNCHANGED state
    // back and hand a client the source session dressed as its own copy.
    if (actionResp?.data?.cancelled === true) {
      throw new Error(`${rt.dialect.displayName} ${action} cancelled by native extension`);
    }
    /**
     * The child's identity comes from `get_state` and from NOWHERE else.
     *
     * Pi's own fork response carries `{text, cancelled}` and its clone response carries
     * `{cancelled}` — neither has ever carried a session file. So falling back to the action
     * response meant falling back to the SOURCE path, and handing a client the session it forked
     * FROM wearing the new session's name: every later prompt, rename and delete would land on the
     * original. A `get_state` that fails, times out, or names the source is refused here instead.
     */
    const stateResp = await rpc({ type: 'get_state' }, 15000);
    const state: PiRpcSessionState | undefined =
      stateResp?.success === true && stateResp.data ? stateResp.data : undefined;
    const childFile = typeof state?.sessionFile === 'string' ? state.sessionFile.trim() : '';
    if (!childFile) {
      throw new Error(
        `${rt.dialect.displayName} ${action} did not report the new session, so the original is being kept rather than returned as the copy.`,
      );
    }
    if (canonicalSessionFile(childFile) === canonicalSessionFile(sessionFile)) {
      throw new Error(
        `${rt.dialect.displayName} ${action} named the original session as its own result, so no copy was returned.`,
      );
    }
    return state!;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith(`${rt.dialect.displayName} `)) throw err;
    throw new Error(`${rt.dialect.displayName} ${action} failed`);
  } finally {
    for (const resolve of pending.values()) resolve({ success: false, error: `${rt.dialect.displayName} ${action} process closed.` });
    pending.clear();
    await endPiChild(proc);
    await Promise.race([Promise.allSettled([stdoutPump, stderrPump]), new Promise((r) => setTimeout(r, 1000))]);
  }
}

/**
 * Drive one `pi --mode rpc` process to export the session HTML to a broker-owned `outputPath`. Returns
 * the path Pi reports it wrote (verified against the requested contained path by the caller). Explicit
 * argv, no shell; structured RPC fields only (rule 9). The process is always torn down in `finally`.
 */
async function runPiExportHtmlRpc(rt: PiDialectRuntime, sessionFile: string, outputPath: string, timeoutMs: number): Promise<string> {
  const bin = await resolveBin(rt);
  if (!bin) throw new Error(`${rt.dialect.displayName} CLI is not available on PATH; cannot export transcript.`);
  const proc = await spawnPi(rt.dialect, bin, ['--mode', 'rpc', '--session', sessionFile], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    cwd: readSessionCwd(sessionFile) ?? undefined,
    env: piProcessEnv(rt, { COSYNCING_NO_BRIDGE: '1' }),
  });
  let reqId = 0;
  const pending = new Map<string, (resp: any) => void>();
  const split = createJsonlSplitter((line) => {
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (obj?.type === 'response' && obj.id && pending.has(obj.id)) {
      pending.get(obj.id)!(obj);
      pending.delete(obj.id);
    }
  });
  const stdoutPump = (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        split(decoder.decode(value, { stream: true }));
      }
    } catch {
      /* process ended */
    }
  })();
  const stderrPump = proc.stderr.getReader().read().catch(() => undefined);
  const rpc = (cmd: Record<string, unknown>): Promise<any> => {
    const id = `export-${++reqId}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) resolve({ success: false, timeout: true, error: `${rt.dialect.displayName} RPC ${cmd.type} timed out` });
      }, timeoutMs);
      pending.set(id, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
      try {
        proc.stdin.write(JSON.stringify({ id, ...cmd }) + '\n');
        proc.stdin.flush();
      } catch {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ success: false, error: `${rt.dialect.displayName} RPC write failed` });
      }
    });
  };
  try {
    const resp = await rpc({ type: 'export_html', outputPath });
    if (resp?.success !== true) {
      if (resp?.timeout) throw new Error(`${rt.dialect.displayName} export_html timed out`);
      throw new Error(`${rt.dialect.displayName} export_html failed`);
    }
    const written = resp?.data?.path ?? resp?.path;
    if (typeof written !== 'string' || !written) throw new Error(`${rt.dialect.displayName} export_html returned no path`);
    return written;
  } finally {
    for (const resolve of pending.values()) resolve({ success: false, error: `${rt.dialect.displayName} export process closed.` });
    pending.clear();
    await endPiChild(proc);
    await Promise.race([Promise.allSettled([stdoutPump, stderrPump]), new Promise((r) => setTimeout(r, 1000))]);
  }
}

function piLifecycleFailure(dialect: PiDialect, action: 'fork' | 'clone', resp: any): string {
  const raw = String(resp?.error ?? '');
  if (/cancel/i.test(raw)) return `${dialect.displayName} ${action} cancelled by native extension`;
  if (resp?.timeout) return `${dialect.displayName} ${action} timed out`;
  // Classified from a known phrase into text WE own. Pi's raw error is never echoed: it can quote
  // provider or filesystem detail, and the redaction rule here is older than this classification.
  if (/invalid entry id/i.test(raw)) {
    return `${dialect.displayName} ${action} failed: the chosen message is not a fork point in this session`;
  }
  return `${dialect.displayName} ${action} failed`;
}

async function piSessionInfoFromState(
  rt: PiDialectRuntime,
  state: PiRpcSessionState,
  fallbackSessionFile: string,
  fallbackCwd: string | undefined,
  tool: string,
  brokerUrl: string,
  bridgeUsesIntegrationFile: boolean,
  action: 'fork' | 'clone',
): Promise<SessionInfo> {
  const file = canonicalSessionFile(typeof state.sessionFile === 'string' && state.sessionFile ? state.sessionFile : fallbackSessionFile);
  const cwd = readSessionCwd(file) ?? fallbackCwd ?? decodeCwdDir(baseDir(file));
  const st = statSafe(file);
  const sessionId = String(state.sessionId ?? '').trim();
  const currentModel = piCurrentModelFromNative(state.model, piThinkingSelector(state));
  const naming = await readSessionNaming(rt, file);
  const title =
    (typeof state.sessionName === 'string' && state.sessionName.trim()) ||
    naming.title;
  const driveBin = await resolveBin(rt);
  return {
    id: sessionIdForFile(file),
    tool,
    title,
    titlePending: naming.titlePending || undefined,
    cwd,
    status: 'idle',
    attachMode: 'observe',
    currentModel,
    model: state.model?.name ? String(state.model.name) : state.model?.id ? String(state.model.id) : undefined,
    createdAt: st?.birthtimeMs || st?.ctimeMs,
    updatedAt: naming.activityAt ?? st?.mtimeMs,
    control: piControlState(rt.dialect, {
      canDrive: driveBin !== null,
      driveState: 'observing',
      terminalSyncActive: false,
      terminalSyncCommand: piTerminalSyncCommand(rt, driveBin, file, brokerUrl, bridgeUsesIntegrationFile),
      extensionInstalled: piBridgeExtensionInstalled(rt),
    }),
  };
}

/** A watched change to a driven session file: how long to let the write settle before reading it. */
const PI_DRIVE_GUARD_DEBOUNCE_MS = 150;
/** A failed check is read again this much later before Drive ends: a runtime event still in the
 *  stdout pipe may yet announce the row the file already holds. */
const PI_DRIVE_GUARD_CONFIRM_MS = 300;

/** omp's first-line title slot: exactly this many UTF-8 bytes, newline included (omp 17.4.2). */
const OMP_TITLE_SLOT_BYTES = 256;

/** Whether a session body starts with omp's own fixed-width v1 title slot, which every whole-body
 *  rewrite omp makes starts with. A replacement without one is not omp's. */
function startsWithOmpTitleSlot(buffer: Buffer): boolean {
  if (buffer.length < OMP_TITLE_SLOT_BYTES || buffer[OMP_TITLE_SLOT_BYTES - 1] !== 0x0a) return false;
  try {
    const slot = JSON.parse(buffer.subarray(0, OMP_TITLE_SLOT_BYTES - 1).toString('utf8'));
    return slot?.type === 'title' && slot.v === 1 && typeof slot.title === 'string'
      && typeof slot.updatedAt === 'string' && typeof slot.pad === 'string';
  } catch {
    return false;
  }
}

/** A row that opens a user turn, as every reader of the file counts one. */
function isPiUserBoundaryMessage(message: any): boolean {
  return message?.role === 'user' || !!piCollabPromptCorrelation(message) || !!piSkillPromptInvocation(message);
}

type PiSessionFileVerdict = { ok: true } | { ok: false; reason: string };

/**
 * What a Drive connection has proved its session file holds, so another writer is noticed when it
 * lands rather than never.
 *
 * The runtime this connection drives appends entries and never changes one it wrote in place; how
 * else it may write the file is the dialect's {@link PiDialect.sessionFileRewrites}. So, against
 * the file as Drive first read it:
 *  - the header keeps its session id, and every entry with an id is still there;
 *  - the file keeps its inode, and every entry keeps its content, unless the dialect rewrites whole
 *    bodies and the new body is one of its own (omp: a new file that starts with omp's title slot,
 *    whose entries omp may have migrated or sanitized as it loaded them);
 *  - user turns appear only as the runtime announces them: a user-boundary row beyond the ones
 *    its `message_start` events announced was written by someone else.
 * A read that fails for any reason but a missing file proves nothing, and is not a verdict.
 */
class PiSessionFileGuard {
  private established = false;
  private sourceId?: string;
  private headerId?: string;
  /** Entry id → hash of its content, for every entry with an id read so far. */
  private readonly entries = new Map<string, string>();
  private baselineUserRows = 0;
  private announcedUserRows = 0;
  /** The stat of the last body proved: an unchanged stat needs no read. */
  private provedStat?: string;

  constructor(
    private readonly path: string,
    private readonly rewrites: PiDialect['sessionFileRewrites'],
  ) {}

  /** The runtime announced a user turn (a user `message_start`), which it persists. */
  announceUserRow(): void {
    this.announcedUserRows += 1;
  }

  /** Adopt the file as it is now; a file that does not exist yet is adopted when it first does. */
  establish(): void {
    this.check();
  }

  check(): PiSessionFileVerdict {
    const stat = statSafe(this.path);
    if (!stat) {
      return this.established
        ? { ok: false, reason: 'The session file was removed.' }
        : { ok: true };
    }
    const statKey = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    if (this.established && statKey === this.provedStat) return { ok: true };
    let snapshot: PiHistoryFileSnapshot;
    try {
      snapshot = readPiHistoryFileSnapshot(this.path);
    } catch {
      return { ok: true };
    }
    const rows = parsePiJsonlRows(snapshot.buffer.toString('utf8').split('\n'));
    let headerId: string | undefined;
    let userRows = 0;
    const seen = new Map<string, string>();
    for (const row of rows) {
      if (row.obj?.type === 'session') {
        if (headerId === undefined && typeof row.obj.id === 'string') headerId = row.obj.id;
        continue;
      }
      if (isPiUserBoundaryMessage(piJsonlRowMessage(row.obj))) userRows += 1;
      const id = typeof row.obj?.id === 'string' && row.obj.id ? row.obj.id : undefined;
      if (id) seen.set(id, createHash('sha256').update(JSON.stringify(row.obj)).digest('base64url'));
    }
    const sourceId = snapshot.identity.sourceId;
    if (!this.established) {
      // Every row the runtime announced before now is in this baseline: adoption happens only
      // before the runtime's first turn or between turns.
      this.established = true;
      this.announcedUserRows = 0;
      this.sourceId = sourceId;
      this.headerId = headerId;
      for (const [id, hash] of seen) this.entries.set(id, hash);
      this.baselineUserRows = userRows;
      this.provedStat = statKey;
      return { ok: true };
    }
    const ownRewrite = sourceId !== this.sourceId;
    if (ownRewrite && (this.rewrites !== 'title-slot' || !startsWithOmpTitleSlot(snapshot.buffer))) {
      return { ok: false, reason: 'The session file was replaced.' };
    }
    if (this.headerId !== undefined && headerId !== this.headerId) {
      return { ok: false, reason: 'The session file was replaced.' };
    }
    for (const [id, hash] of this.entries) {
      const now = seen.get(id);
      if (now === undefined || (!ownRewrite && now !== hash)) {
        return { ok: false, reason: 'The session history was rewritten.' };
      }
    }
    if (userRows - this.baselineUserRows > this.announcedUserRows) {
      return { ok: false, reason: 'Another program added a prompt to the session file.' };
    }
    this.sourceId = sourceId;
    this.entries.clear();
    for (const [id, hash] of seen) this.entries.set(id, hash);
    this.provedStat = statKey;
    return { ok: true };
  }
}

class PiConnection implements SessionConnection {
  // Every row this connection streams live carries the key its session-file entry gets on reload:
  // assistant text and thinking by the message's own timestamp (`piAssistantKeyBase`), upstream Pi
  // prompts through `PiUserEchoRegistry`, OMP prompts by the correlation their entry persists. So
  // it does not declare `liveRowsRekeyedInHistory`, and the broker serves it a history refresh.
  private readonly handlers = new Set<AgentMessageHandler>();
  private proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | undefined;
  private reqId = 0;
  private readonly pendingRpc = new Map<string, (resp: any) => void>();
  /** The command type of each pending request, for the one refusal an older build sends without an id. */
  private readonly pendingRpcTypes = new Map<string, string>();
  /** The levels the runtime listed for one model (omp in its state, Pi on request), by model key. */
  private thinkingCatalog: { model: string; catalog: PiThinkingCatalog } | undefined;
  /** omp's selectors for every model with reasoning, once a state showed this build lists them. */
  private thinkingSelectors: string[] | undefined;
  /** The build refused `get_available_thinking_levels`: it lacks the command, so it is not asked again. */
  private thinkingLevelsRefused = false;
  /** Usage written while no turn was open (an idle cache warm): the next turn's, as a reload counts it. */
  private heldUsage: { tokens?: PiOpenTurn['tokens'] } = {};
  /** Connection-wide prompt transaction tail. Broker clients have independent WebSocket queues,
   *  so the adapter must serialize native-state reconciliation, optimistic FIFO mutation, model
   *  override, and prompt acknowledgement across every caller sharing this PiConnection. */
  private promptDeliveryTail: Promise<void> = Promise.resolve();
  /** extension UI requests awaiting a user decision: requestId → method, and whether the run that
   *  was streaming when it arrived owns it (Pi settles such a dialog silently when the run aborts,
   *  and emits nothing that says so). */
  private readonly pendingUi = new Map<string, PiPendingUi>();
  /** The exact permission/question-request frames still UNRESOLVED — replayed on attach via
   *  {@link getPending} so a client joining a blocked Pi session sees the box, not just the badge.
   *  Tracked centrally in {@link emit} and cleared on the matching *-resolved frame. (Issue G.) */
  private readonly pendingFrames = new Map<string, AgentMessage>();
  /** Reasons {@link sessionStatsMessages} has already reported, so a replay that
   *  cannot reach a live agent logs once rather than once per history read. */
  private readonly statsUnavailableReported = new Set<string>();
  private streaming = false;
  /** A partial model switch could not be rolled back or reconciled. No later prompt may reach Pi
   *  until get_state succeeds and republishes the actual native selection. */
  private modelStateUncertain = false;
  /** Per-turn counter: Pi's message_update carries no message.id, so without this every turn's
   *  deltas share a constant key ('m:…') and the app collapses all turns into one growing bubble.
   *  Seeded from the session file's entry count at {@link start}: a reconnect constructs a fresh
   *  connection, and a counter restarting at 0 would key a NEW turn's deltas onto the OLDEST
   *  retained bubble a client still holds — the mid-transcript "text appears at the top" scramble.
   *  Entries grow with every turn, so the seed strictly exceeds every previously-issued number
   *  (the same rule the bridge extension applies at hello). */
  private turnSeq = 0;
  /** The assistant message streaming now. Its deltas are keyed as its session entry will be on
   *  reload: `<base>:t|r:<ordinal>`, the base from the message's timestamp and the ordinal of the
   *  non-empty block among blocks of its kind. `turnSeq` keys only a stream that carries no
   *  timestamp, which no measured Pi or OMP stream does. */
  private streamingAssistant: {
    rawBase?: string;
    base?: string;
    ordinals: { text: Map<number, number>; thinking: Map<number, number> };
  } | undefined;
  /** Assistant messages per key base in this session, seeded from the file at start and counted
   *  as `mapPiMessages` counts them (see {@link nextPiAssistantKeyBase}). */
  private readonly assistantKeyBaseCounts = new Map<string, number>();
  /** Tool-call arguments by callId, so a later tool_execution_end can recover the edited file's path
   *  (Pi's result event carries no args) for the canonical tool-result `path` chip. */
  private readonly toolArgs = new Map<string, any>();
  /** Per-prompt counter for the optimistic user-message key, so the app's keyed history-vs-live
   *  dedupe has a stable (non-random) key to work with — matching OpenCode's keyed user-messages.
   *  Seeded with {@link turnSeq} for the same reconnect-collision reason. */
  private userSeq = 0;
  /** Durable per-user-turn ordinal shared with the JSONL mapper and bridge (`u0`, `u1`, ...).
   *  Unlike the optimistic user bubble key, this is reproducible after reload even though Pi's
   *  live user message carries no native entry id. */
  private nextUserTurnOrdinal = 0;
  private lastUserMessageKey: string | undefined;
  /** Optimistic prompt keys not yet consumed by a user `message_start` — FIFO, because a queued
   *  steer/follow-up is consumed in send order. The durable summary ordinal is allocated only when
   *  the turn actually starts, so a rejected/dropped prompt cannot leave a reload-visible gap. */
  private readonly pendingUserTurns: string[] = [];
  /** Optimistic prompt payloads retained until Pi emits the native user message_start. Re-emitting
   *  the same key with queued:false is the live delivery acknowledgement the original app socket
   *  needs; a later filesystem replay cannot repair a socket that never reconnects. */
  private readonly pendingUserEchoes = new Map<string, {
    text: string;
    sentAt: number;
    clientKey?: string;
    imageCount?: number;
  }>();
  /** OMP's RPC `prompt` ACK precedes the async extension send. A broker prompt is accepted only
   *  after the exact collab-prompt reaches native message_start; an uncorrelated extension-send
   *  failure is safe to attribute because prompt delivery is serialized and at most one waiter
   *  exists. */
  private readonly pendingNativePromptAcks = new Map<string, {
    resolve: () => void;
    reject: (error: Error) => void;
    timer?: ReturnType<typeof setTimeout>;
  }>();
  /** OMP prompts its queue already listed (`queue_update`): accepted and waiting for omp's next
   *  turn boundary, not yet started. Until they start, a degraded stream links no fallback turn. */
  private readonly ompQueuedPromptKeys = new Set<string>();
  /** The prompt texts omp's queue listed last (steering, then follow-up). */
  private ompQueuedTexts: string[] = [];
  private closed = false;
  /** When the current RUN began: stamped at agent_start. Only the FALLBACK turn anchor (a
   *  degraded stream that never forwards `message_start`) consumes it; the authoritative
   *  anchor is the opening user message itself, matching the JSONL mapper. */
  private runStartedAt: number | undefined;
  /** The OPEN user turn — one summary per USER TURN, the same authority model as
   *  {@link mapPiMessages}: a user message entering the conversation closes the previous
   *  turn and opens its own; a terminal stopReason closes immediately; agent_end closes
   *  whatever remains. One summary per RUN diverged from every reload of the JSONL file
   *  as soon as a run batched queued steer/follow-up turns. */
  private currentRun:
    | {
        key: string;
        turnId: string;
        userMessageKey?: string;
        startedAt?: number;
        /** Any assistant streaming reached this turn — distinguishes a degraded stream that
         *  never forwards message_end (close at run end) from a prompt the agent truly never
         *  answered (suppress, as the mapper does). */
        sawAssistantActivity?: boolean;
        lastAssistant?: { stopReason?: string; errored: boolean; completedAt?: number };
        tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number };
      }
    | undefined;
  /** A terminal-looking assistant error is provisional while Pi/OMP retries the
   * same native user turn. The run remains keyed to that user until a later
   * successful assistant or explicit retry exhaustion closes it. */
  private retryActive = false;
  /** omp yielded the run with a non-terminal `agent_end{awaitingAsyncWork}`: background work it
   *  started (async bash, subagents) is still running, and omp starts its own wake-up run when that
   *  lands. The session is not settled, so it stays running; `session_settled` is the end when no
   *  wake-up run comes. */
  private awaitingAsyncWork = false;
  /** Stop ended a yielded run here, and omp's own close of it has not arrived yet: once the abort
   *  unwinds, omp ends the run with the `agent_end` it stored, encoded terminal, then settles
   *  (omp 19.1.0 source: `abort`, `#checkRun`, `#closeRun`, `loop-end-wire.ts`). Cleared by that
   *  close, or by the next `agent_start` when a run begins first. */
  private stoppedYieldCloses = false;
  /** What this Drive has proved its session file holds. Made once the runtime has answered (so it
   *  has loaded the file, and its own load-time migration is not taken for a rewrite), or at the
   *  first prompt when it never answered at start. */
  private guard?: PiSessionFileGuard;
  private readonly guardWatchers: FSWatcher[] = [];
  private guardTimer?: ReturnType<typeof setTimeout>;
  /** A check failed once and is read again before Drive ends. */
  private guardSuspect = false;
  /** Slash-command prompts sent outside the optimistic FIFO whose answer has not come back. */
  private commandDeliveries = 0;
  /** Another program wrote the session file: this connection is read-only and closing. */
  private demoted = false;

  constructor(
    private readonly rt: PiDialectRuntime,
    private readonly sessionPath: string,
    private readonly cwd: string | undefined,
    readonly info: SessionInfo,
    /** Upstream Pi only: OMP's prompt entries persist their own correlation. */
    private readonly userEchoes?: PiUserEchoRegistry,
  ) {}

  private emit(m: AgentMessage): void {
    // Track pending permission/question requests so they replay on a later attach (Issue G); clear on
    // the matching resolution. requestId is the dedup key the UI also uses, so replay is idempotent.
    if (m.type === 'permission-request' || m.type === 'question-request') this.pendingFrames.set(m.requestId, m);
    else if (m.type === 'permission-resolved' || m.type === 'question-resolved') this.pendingFrames.delete(m.requestId);
    for (const h of this.handlers) {
      try {
        h(m);
      } catch {
        /* isolate */
      }
    }
  }

  /** Unresolved permission/question requests, replayed AFTER history on attach so a client joining a
   *  blocked session gets the box (the Hub's live snapshot only carries in-flight text). (Issue G.) */
  getPending(): AgentMessage[] {
    return [...this.pendingFrames.values()];
  }

  subscribe(handler: AgentMessageHandler): Unsubscribe {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async start(): Promise<void> {
    // Resolve the absolute binary path so Windows picks up `pi.cmd`/`pi.exe` (Bun.spawn won't append
    // those itself); fall back to the bare binary name for PATH lookup elsewhere.
    const bin = await resolveBin(this.rt);
    if (!bin) {
      throw new Error(`${this.rt.dialect.displayName} mutable runtime is not ready, so this session cannot be driven.`);
    }
    const args = ['--mode', 'rpc', '--session', this.sessionPath];
    const selected = this.info.currentModel;
    if (selected?.modelID) {
      args.push('--model', selected.providerID ? `${selected.providerID}/${selected.modelID}` : selected.modelID);
      const effort = normalizePiThinkingLevel(selected.reasoningEffort);
      // `auto` stays off argv: only an omp that lists it takes it, and the session file it wrote
      // already restores it.
      if (effort && effort !== 'auto') args.push('--thinking', effort);
    }
    this.proc = await spawnPi(this.rt.dialect, bin, args, {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      cwd: this.cwd && existsSync(this.cwd) ? this.cwd : undefined,
      // COSYNCING_NO_BRIDGE: this pi is broker-owned (resume-under-broker). The global bridge extension
      // auto-loads in EVERY pi; without this flag a broker-spawned pi would itself try to bridge back
      // to the broker (a loop / double-owner). The flag tells the extension to stay dormant here.
      env: piProcessEnv(this.rt, { COSYNCING_NO_BRIDGE: '1' }),
    });
    // A child that dies on its own must reach the SAME settle path a deliberate
    // teardown takes. `ompNativePromptAckDeadlineMs` leaves a steered prompt's
    // ack deliberately unbounded — native OMP may not emit its correlated
    // message_start until an arbitrarily long span reaches a turn boundary, so a
    // wall-clock shortcut would reject prompts that were going to arrive — and
    // names "connection close" as one of the three things that DO settle it.
    // Nothing watched the child, so that path was unreachable on child death:
    // the ack never settled, `sendPromptCritical` never returned, and
    // `promptDeliveryTail` held every later prompt on this connection forever.
    // This closes the connection instead of shortening the deadline, so the
    // documented settle site fires without weakening the correlation rule.
    void this.proc.exited.then(() => {
      if (this.closed) return;
      void this.close().catch(() => { /* teardown is best-effort */ });
    }).catch(() => { /* exit already reported through the normal paths */ });
    // Seed the live key namespaces above every entry already in this session,
    // so a reconnect's fresh counters can never re-issue a key an earlier
    // connection's turns already own (see the field docs).
    try {
      const raw = readRegularFileSync(this.sessionPath, 'utf8');
      this.turnSeq = countJsonlLines(raw);
      this.userSeq = this.turnSeq;
      this.nextUserTurnOrdinal = countPiJsonlUserMessages(raw);
      const rows = parsePiJsonlRows(raw.split('\n'));
      for (const row of activePiJsonlRows(rows)) {
        const message = piJsonlRowMessage(row.obj);
        const base = message?.role === 'assistant' ? piAssistantKeyBase(message) : undefined;
        if (base) nextPiAssistantKeyBase(base, this.assistantKeyBaseCounts);
      }
      this.heldUsage = { tokens: piTrailingUsage(rows) };
    } catch {
      /* a fresh session file may not exist yet — counters stay at 0 */
    }
    const split = createJsonlSplitter((line) => this.onLine(line));
    void (async () => {
      const reader = this.proc!.stdout.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          split(decoder.decode(value, { stream: true }));
        }
      } catch {
        /* process ended */
      }
    })();
    // Best-effort (bounded): learn the active model + display name so the picker shows what's current.
    try {
      const st = await Promise.race([
        this.rpc<any>({ type: 'get_state' }),
        new Promise<any>((r) => setTimeout(() => r(null), 2500)),
      ]);
      const m = st?.data?.model;
      const currentModel = piCurrentModelFromNative(m, piThinkingSelector(st?.data));
      if (currentModel) {
        this.info.currentModel = currentModel;
        this.info.model = String(m?.name ?? m?.id ?? currentModel.modelID);
      }
      if (st?.data?.sessionName) this.info.title = String(st.data.sessionName);
      if (st?.success === true) this.establishGuard();
    } catch {
      /* state unavailable — picker still works via listModels() */
    }
  }

  /** Nothing of this Drive's is in flight: the file must hold what was proved plus the rows the
   *  runtime announced. While a turn runs its rows are its own, and the run's end checks again. */
  private guardQuiescent(): boolean {
    return !this.streaming && this.pendingUserTurns.length === 0 && this.commandDeliveries === 0;
  }

  private establishGuard(): void {
    if (this.guard || this.closed) return;
    this.guard = new PiSessionFileGuard(this.sessionPath, this.rt.dialect.sessionFileRewrites);
    this.guard.establish();
    // Watch the file so another writer is seen when it lands, not at the next prompt. The directory
    // watch also sees a file renamed onto the path; the file watch serves where it does not.
    const name = basename(this.sessionPath);
    const changed = (): void => this.scheduleGuardCheck(PI_DRIVE_GUARD_DEBOUNCE_MS);
    const watchers: Array<() => FSWatcher> = [
      () => watch(dirname(this.sessionPath), { persistent: false }, (_event, filename) => {
        if (filename != null && String(filename) !== name) return;
        changed();
      }),
      () => watch(this.sessionPath, { persistent: false }, changed),
    ];
    for (const start of watchers) {
      try {
        const watcher = start();
        watcher.on('error', () => { /* the pre-prompt check still holds */ });
        this.guardWatchers.push(watcher);
      } catch {
        /* the pre-prompt check still holds */
      }
    }
  }

  private scheduleGuardCheck(delayMs: number): void {
    if (this.closed || !this.guard || this.guardTimer) return;
    this.guardTimer = setTimeout(() => {
      this.guardTimer = undefined;
      this.runGuardCheck();
    }, delayMs);
    this.guardTimer.unref?.();
  }

  private runGuardCheck(): void {
    if (this.closed || !this.guard) return;
    if (!this.guardQuiescent()) {
      // The run's end checks again, from the start.
      this.guardSuspect = false;
      return;
    }
    const verdict = this.guard.check();
    if (verdict.ok) {
      this.guardSuspect = false;
      return;
    }
    if (!this.guardSuspect) {
      this.guardSuspect = true;
      this.scheduleGuardCheck(PI_DRIVE_GUARD_CONFIRM_MS);
      return;
    }
    this.demote(verdict.reason);
  }

  /** Before mutation, verify native ownership and unread file changes. Unknown native evidence
   *  refuses this action; a confirmed competing writer ends the stale Drive. */
  private async assertSessionFileOwned(): Promise<void> {
    try { await assertNoPiNativeOwner(this.sessionPath, this.rt.dialect.displayName); } catch (error) {
      // Unavailable evidence refuses this mutation, without destroying a valid shared Drive.
      if (isOwnershipConflictError(error) && error.conflict === 'terminal-private') this.demote(error.message);
      throw error;
    }
    if (!this.guard) {
      this.establishGuard();
      return;
    }
    if (!this.guardQuiescent()) return;
    let verdict = this.guard.check();
    if (!verdict.ok) {
      await Bun.sleep(PI_DRIVE_GUARD_CONFIRM_MS);
      if (this.closed) throw new Error(`${this.rt.dialect.displayName} Drive connection is closed.`);
      verdict = this.guard.check();
    }
    if (verdict.ok) return;
    throw new Error(this.demote(verdict.reason));
  }

  /**
   * Another program wrote the session file, so the runtime this connection drives holds a history
   * the file no longer has: Drive ends for every client now, and nothing more reaches the runtime.
   * Taking over again starts one that reads the file afresh.
   */
  private demote(reason: string): string {
    const message = `${reason} ${PRODUCT_IDENTITY.productName} stopped driving this ${this.rt.dialect.displayName} session; take it over again to drive it.`;
    if (this.closed || this.demoted) return message;
    this.demoted = true;
    this.withdrawPendingUi(() => true);
    this.info.status = 'idle';
    this.info.attachMode = 'observe';
    this.info.control = {
      drive: { supported: true, state: 'observing', reason: message },
      terminalSync: this.info.control?.terminalSync ?? { supported: false, syncAvailable: false, active: false },
    };
    this.emit({ type: 'status', status: 'idle' });
    this.emit({
      type: 'metadata-update', key: 'sessionInfo',
      value: { status: 'idle', attachMode: 'observe', control: this.info.control },
    });
    this.emit({ type: 'error', message });
    void this.close().catch(() => { /* teardown is best-effort */ });
    return message;
  }

  /** Close the dialogs Pi is waiting on that `which` selects: the runtime is told each was
   *  cancelled, and every client that it is no longer open. */
  private withdrawPendingUi(which: (ui: PiPendingUi) => boolean): void {
    for (const [requestId, ui] of [...this.pendingUi]) {
      if (!which(ui)) continue;
      this.pendingUi.delete(requestId);
      this.write({ type: 'extension_ui_response', id: requestId, cancelled: true });
      this.emit(this.pendingFrames.get(requestId)?.type === 'question-request'
        ? { type: 'question-resolved', requestId }
        : { type: 'permission-resolved', requestId, decision: 'external' });
    }
  }

  /** The runtime closed a dialog itself (omp `cancel{targetId}`: its timeout, or the run's abort):
   *  every client is told it is no longer open. The runtime already settled it, so nothing is sent. */
  private releasePendingUi(requestId: string): void {
    if (!this.pendingUi.delete(requestId)) return;
    this.emit(this.pendingFrames.get(requestId)?.type === 'question-request'
      ? { type: 'question-resolved', requestId }
      : { type: 'permission-resolved', requestId, decision: 'external' });
  }

  private write(obj: unknown): void {
    if (!this.proc) return;
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
    this.proc.stdin.flush();
  }

  private rpc<T = any>(cmd: Record<string, unknown>): Promise<T> {
    // Nothing answers a closed connection: fail now rather than at the timeout.
    if (this.closed) return Promise.resolve({ success: false, error: `${this.rt.dialect.displayName} Drive connection is closed.` } as T);
    const id = `rpc-${++this.reqId}`;
    return new Promise<T>((resolve) => {
      this.pendingRpc.set(id, resolve);
      this.pendingRpcTypes.set(id, String(cmd.type));
      this.write({ id, ...cmd });
      setTimeout(() => {
        this.pendingRpcTypes.delete(id);
        if (this.pendingRpc.delete(id)) resolve({ success: false, timeout: true } as T);
      }, 15000);
    });
  }

  private onLine(line: string): void {
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    // Pi announces each entry it appends; usage spent outside a message (a cache warm) is one. omp
    // announces none, so its model usage reaches the totals when the file is read again.
    if (obj.type === 'entry_appended') {
      const usage = piUsageEntryUsage(obj.entry);
      if (usage) accumulatePiUsage(this.currentRun ?? this.heldUsage, usage);
      return;
    }
    if (obj.type === 'response' && obj.id && this.pendingRpc.has(obj.id)) {
      if (obj.command === 'get_state' && obj.success === true) this.noteThinkingState(obj.data);
      this.pendingRpc.get(obj.id)!(obj);
      this.pendingRpc.delete(obj.id);
      this.pendingRpcTypes.delete(obj.id);
      return;
    }
    const refusedProbe = piUnansweredProbeRefusal(obj, this.pendingRpcTypes);
    if (refusedProbe) {
      this.pendingRpcTypes.delete(refusedProbe);
      this.pendingRpc.get(refusedProbe)?.(obj);
      this.pendingRpc.delete(refusedProbe);
      return;
    }
    if (
      this.rt.dialect.toolId === 'omp'
      && obj.type === 'response'
      && obj.command === 'extension_send'
      && obj.success === false
      && !obj.id
    ) {
      const pending = this.pendingNativePromptAcks.values().next().value;
      pending?.reject(new Error('OMP rejected the broker prompt before native persistence.'));
      return;
    }
    this.handleEvent(obj);
  }

  /** Close the open user turn with the JSONL mapper's exact rule set: status from the last
   *  assistant's terminal stopReason (error > cancelled > done), completion clock only from
   *  assistant-end evidence (or the supplied run-end clock), duration only when both clocks
   *  exist and agree, and NO summary at all for a prompt the agent never answered — the same
   *  hollow-summary guard `mapPiMessages` applies, so live and reload agree turn for turn. */
  private closeCurrentRun(fallbackCompletedAt?: number): void {
    const run = this.currentRun;
    if (!run) return;
    this.currentRun = undefined;
    this.retryActive = false;
    let last = run.lastAssistant;
    // A degraded RPC stream may expose deltas but omit message_end. Keep the same fallback the
    // bridge applies: assistant activity is enough for a summary, but not enough to invent an end
    // clock unless agent_end supplied one. A prompt with no assistant evidence is still suppressed.
    if (!last && run.sawAssistantActivity) last = { errored: false, completedAt: undefined };
    if (!last) return;
    const terminal = piTerminalStopReason(last.stopReason);
    const completedAt = last.completedAt ?? fallbackCompletedAt;
    const totalRuntimeMs =
      run.startedAt != null && completedAt != null && completedAt >= run.startedAt
        ? completedAt - run.startedAt
        : undefined;
    this.emit({
      type: 'run-summary',
      key: run.key,
      turnId: run.turnId,
      userMessageKey: run.userMessageKey,
      status: last.errored ? 'error' : (terminal ?? 'done'),
      ...(run.startedAt != null ? { startedAt: run.startedAt } : {}),
      ...(completedAt != null ? { completedAt } : {}),
      ...(totalRuntimeMs != null ? { totalRuntimeMs } : {}),
      ...(run.tokens ? { tokens: run.tokens } : {}),
      source: this.rt.dialect.eventSources.rpc,
    });
  }

  /** Open the assistant message a `message_start` (or, on a stream that omits it, the first update)
   *  announces, under the key base its session entry will have. */
  private beginStreamingAssistant(message: any): void {
    const rawBase = piAssistantKeyBase(message);
    const base = rawBase ? nextPiAssistantKeyBase(rawBase, this.assistantKeyBaseCounts) : undefined;
    this.streamingAssistant = {
      ...(rawBase ? { rawBase } : {}),
      ...(base ? { base } : {}),
      ordinals: { text: new Map(), thinking: new Map() },
    };
  }

  /** The key of the block a text/thinking delta grows: the same key `mapPiMessage` gives that
   *  block in the persisted message, so the history copy replaces the streamed row. */
  private streamedBlockKey(kind: 'text' | 'thinking', contentIndex: unknown, partial: any): string {
    const partialBase = piAssistantKeyBase(partial);
    if (!this.streamingAssistant || (partialBase && partialBase !== this.streamingAssistant.rawBase)) {
      this.beginStreamingAssistant(partial);
    }
    const streaming = this.streamingAssistant!;
    const suffix = kind === 'text' ? 't' : 'r';
    if (!streaming.base) return `t${this.turnSeq}:${suffix}`;
    const index = typeof contentIndex === 'number' && Number.isInteger(contentIndex) ? contentIndex : -1;
    const ordinals = streaming.ordinals[kind];
    let ordinal = ordinals.get(index);
    if (ordinal === undefined) {
      // The partial holds every block before this one complete, so counting its non-empty blocks
      // of this kind gives the ordinal history assigns. First-seen order is the fallback for an
      // update that carries no partial.
      ordinal = piAssistantBlockOrdinal(partial, index, kind) ?? ordinals.size;
      ordinals.set(index, ordinal);
    }
    return `${streaming.base}:${suffix}:${ordinal}`;
  }

  /** The usage written while no turn was open, for the turn opening now. */
  private takeHeldUsage(): { tokens?: PiOpenTurn['tokens'] } {
    const tokens = this.heldUsage.tokens;
    this.heldUsage = {};
    return tokens ? { tokens } : {};
  }

  /** Degraded RPC fallback: Pi normally emits turn_start BEFORE the user message_start, so
   *  turn_start itself must never mint a summary. If a runtime omits the user event entirely,
   *  the first assistant event opens the turn here using the run clock and queued prompt link. */
  private ensureCurrentRun(): void {
    if (this.currentRun) return;
    const anchor = `u${this.nextUserTurnOrdinal++}`;
    const ompCorrelationPending = this.rt.dialect.toolId === 'omp'
      && (this.pendingNativePromptAcks.size > 0 || this.ompQueuedPromptKeys.size > 0);
    this.currentRun = {
      key: `${this.rt.dialect.eventKeyNamespace}${anchor}`,
      turnId: anchor,
      // A degraded OMP stream that omits its exact custom message_start has not proved which
      // broker prompt entered the transcript. Leave the fallback unlinked and let the bounded
      // persistence waiter close the child instead of assigning a FIFO key.
      userMessageKey: ompCorrelationPending
        ? undefined
        : this.consumePendingUserTurn() ?? this.lastUserMessageKey,
      startedAt: this.runStartedAt ?? Date.now(),
      ...this.takeHeldUsage(),
    };
    this.emit({ type: 'run-summary', ...this.currentRun, status: 'running', source: this.rt.dialect.eventSources.rpc });
  }

  /** Remove one prompt that never reached Pi's agent loop without disturbing older/newer queued
   *  prompts. A blanket shift/pop is wrong when several steers are pending: the later successful
   *  message_start must still consume its own optimistic bubble key. */
  private removePendingUserTurn(userKey: string): void {
    this.ompQueuedPromptKeys.delete(userKey);
    const index = this.pendingUserTurns.indexOf(userKey);
    if (index !== -1) this.pendingUserTurns.splice(index, 1);
    this.pendingUserEchoes.delete(userKey);
    this.userEchoes?.retire(userKey);
  }

  /** Correlate an upstream Pi prompt's echo key with the entry Pi will write for it, fenced at the
   *  file's current line count (see {@link PiUserEchoRegistry}). */
  private recordUserEcho(key: string, text: string, clientKey: string | undefined): void {
    if (!this.userEchoes) return;
    let fenceLine = 0;
    try {
      fenceLine = countJsonlLines(readRegularFileSync(this.sessionPath, 'utf8'));
    } catch {
      /* no file yet: Pi writes the entry, and every other, after line 0 */
    }
    this.userEchoes.add(key, fenceLine, text, clientKey, fileHistorySourceIdentity(this.sessionPath));
  }

  /** Prompts sent but never started can no longer produce an entry. */
  private retirePendingUserTurns(): void {
    for (const key of this.pendingUserTurns) this.userEchoes?.retire(key);
  }

  /** `text` is the entering user message's text. Upstream Pi starts prompts in the order they were
   *  sent, so a message carrying a later pending prompt's text means the ones before it never
   *  produced a message (an extension command or input handler took them). They are skipped and
   *  retired, exactly as {@link PiUserEchoRegistry.assigner} skips them for history. */
  private consumePendingUserTurn(nativeSentAt?: number, expectedKey?: string, text?: string): string | undefined {
    let index = expectedKey === undefined ? 0 : this.pendingUserTurns.indexOf(expectedKey);
    if (expectedKey === undefined && text !== undefined && this.userEchoes) {
      const matched = this.pendingUserTurns.findIndex((key) => this.pendingUserEchoes.get(key)?.text === text);
      for (const skipped of matched > 0 ? this.pendingUserTurns.splice(0, matched) : []) {
        this.pendingUserEchoes.delete(skipped);
        this.userEchoes.retire(skipped);
      }
      index = 0;
    }
    if (index < 0) return undefined;
    const [userKey] = this.pendingUserTurns.splice(index, 1);
    if (!userKey) return undefined;
    const echo = this.pendingUserEchoes.get(userKey);
    this.pendingUserEchoes.delete(userKey);
    if (echo) {
      this.emit({
        type: 'user-message',
        text: echo.text,
        key: userKey,
        turnId: userKey,
        sentAt: nativeSentAt ?? echo.sentAt,
        ...(echo.clientKey ? { clientKey: echo.clientKey } : {}),
        ...(echo.imageCount ? { imageCount: echo.imageCount } : {}),
        queued: false,
      });
    }
    return userKey;
  }

  private awaitNativePromptAck(userKey: string, deadlineMs?: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = deadlineMs === undefined ? undefined : setTimeout(() => {
        if (!this.pendingNativePromptAcks.delete(userKey)) return;
        reject(new Error('OMP did not persist the broker prompt before the delivery deadline.'));
      }, deadlineMs);
      this.pendingNativePromptAcks.set(userKey, {
        timer,
        resolve: () => {
          if (timer !== undefined) clearTimeout(timer);
          this.pendingNativePromptAcks.delete(userKey);
          resolve();
        },
        reject: (error) => {
          if (timer !== undefined) clearTimeout(timer);
          this.pendingNativePromptAcks.delete(userKey);
          reject(error);
        },
      });
    });
  }

  private resolveNativePromptAck(userKey: string): void {
    this.pendingNativePromptAcks.get(userKey)?.resolve();
  }

  /**
   * omp 19.1.0 lists the prompts it has queued (`queue_update`, captured): on each enqueue (before
   * the prompt's RPC response), when a queued prompt starts, and when an abort clears the list. A
   * prompt sent while a run is open otherwise proves itself only when it starts, at omp's next turn
   * boundary, and every later prompt waits behind it. Prompt delivery is serialized, so at most one
   * prompt is waiting; a snapshot that lists its text once more than the last one did is omp
   * accepting it, so its sender, and the prompts after it, need not wait for that boundary. Its row
   * stays queued until its exact correlated message starts.
   */
  private noteOmpQueue(ev: any): void {
    const texts = [...(Array.isArray(ev?.steering) ? ev.steering : []), ...(Array.isArray(ev?.followUp) ? ev.followUp : [])]
      .filter((text: unknown): text is string => typeof text === 'string');
    const count = (list: string[], text: string): number => list.filter((entry) => entry === text).length;
    const [waiting, ...others] = this.pendingNativePromptAcks.keys();
    const text = waiting && !others.length ? this.pendingUserEchoes.get(waiting)?.text : undefined;
    if (waiting && text !== undefined && count(texts, text) > count(this.ompQueuedTexts, text)) {
      this.ompQueuedPromptKeys.add(waiting);
      this.resolveNativePromptAck(waiting);
    }
    this.ompQueuedTexts = texts;
  }

  /** The end of a run the runtime will not continue: a terminal `agent_end`, or `session_settled`
   *  after a yield whose background work ended without a wake-up run. */
  private finishRun(ev: any): void {
    this.streaming = false;
    this.awaitingAsyncWork = false;
    this.retryActive = false;
    this.runStartedAt = undefined;
    // Their echoes stay in the registry: upstream Pi delivers a steer that arrived while the run
    // was ending in a continuation run after this event (`_handlePostAgentRun`), and a history
    // read then keys its entry by that echo.
    this.pendingUserTurns.length = 0; // unconsumed queue entries died with the run
    this.pendingUserEchoes.clear();
    // Whatever is still open closes at the run's end clock. A degraded stream that
    // streamed assistant output but forwards no message_end still gets its summary; a
    // prompt the agent truly never answered is suppressed, exactly as the mapper does.
    this.closeCurrentRun(nativeTimeMs(ev.timestamp) ?? Date.now());
    // A dialog the run raised cannot outlive it: Pi settled it with the run (an abort or its
    // timeout resolves it without a word), so its card must close too. Pi ignores a reply for a
    // dialog it no longer holds.
    this.withdrawPendingUi((ui) => ui.duringRun);
    this.emit({ type: 'status', status: 'idle' });
    void this.emitSessionStats();
    // Changes watched during the run were left to its end.
    this.scheduleGuardCheck(PI_DRIVE_GUARD_DEBOUNCE_MS);
  }

  private handleEvent(ev: any): void {
    switch (ev.type) {
      case 'agent_start':
        this.streaming = true;
        this.awaitingAsyncWork = false;
        this.stoppedYieldCloses = false;
        // The run's start clock — consumed only by the FALLBACK turn anchor below; the
        // authoritative anchor is the opening user message itself (message_start).
        this.runStartedAt = nativeTimeMs(ev.timestamp) ?? Date.now();
        this.emit({ type: 'status', status: 'running' });
        return;
      case 'message_start': {
        // A user message ENTERING the conversation — typed prompt or queued steer/follow-up
        // consumed mid-run — is the user-turn boundary, exactly as its JSONL entry is for
        // mapPiMessages: it closes the previous turn and opens its own. Grouping summaries per
        // RUN instead left one summary spanning every queued turn, so count, keys, timing and
        // token grouping all changed on the first reload of the session file.
        const m = ev.message;
        if (m?.role === 'assistant') {
          this.beginStreamingAssistant(m);
          return;
        }
        const correlation = piCollabPromptCorrelation(m);
        // A skill invocation is a user turn to EVERY reader of the durable file
        // — `mapPiMessage`, `mapPiMessages`, `countPiJsonlUserMessages` and the
        // bridge extension all treat it as one — and was not one here. So
        // `/skill:foo` on a Drive session folded its output, clocks and tokens
        // into the previous summary and did not advance the user ordinal, and a
        // reload then split the turn and re-keyed every later run-summary.
        const skill = piSkillPromptInvocation(m);
        if (m?.role !== 'user' && !correlation && !skill) return;
        // The runtime persists the row it announces: this one is not another writer's.
        this.guard?.announceUserRow();
        this.closeCurrentRun();
        // Hoisted above the emit below so a skill row can carry the SAME key the
        // mapper will derive for it on reload (`skillUserKey ?? …`, which the
        // caller passes as this ordinal anchor). Computed exactly once per
        // boundary, as before.
        const ordinalAnchor = `u${this.nextUserTurnOrdinal++}`;
        const userStartedAt = correlation?.sentAt
          ?? nativeTimeMs(m.timestamp)
          ?? nativeTimeMs(ev.timestamp)
          ?? Date.now();
        const pendingUserKey = this.consumePendingUserTurn(
          userStartedAt,
          correlation?.messageKey,
          correlation || skill ? undefined : contentToText(m.content),
        );
        const userKey = pendingUserKey ?? correlation?.messageKey
          ?? (skill ? ordinalAnchor : undefined);
        if (!pendingUserKey && !correlation && skill) {
          // Same shape the mapper produces for this entry: text from the
          // invocation, key AND turnId the ordinal anchor. A key that differed
          // would show one bubble live and a second on reload.
          const skillImages = contentImageCount(m.content);
          if (skill.text || skillImages > 0) this.emit({
            type: 'user-message',
            text: skill.text,
            key: ordinalAnchor,
            turnId: ordinalAnchor,
            sentAt: skill.sentAt ?? userStartedAt,
            ...(skillImages ? { imageCount: skillImages } : {}),
            queued: false,
          });
        }
        if (!pendingUserKey && correlation) {
          const text = contentToText(m.content);
          const imageCount = contentImageCount(m.content);
          if (text || imageCount > 0) this.emit({
            type: 'user-message',
            text,
            key: correlation.messageKey,
            turnId: correlation.messageKey,
            sentAt: correlation.sentAt,
            ...(correlation.clientKey ? { clientKey: correlation.clientKey } : {}),
            ...(imageCount ? { imageCount } : {}),
            queued: false,
          });
        }
        if (correlation) {
          this.resolveNativePromptAck(correlation.messageKey);
          this.ompQueuedPromptKeys.delete(correlation.messageKey);
        }
        const anchor = correlation?.messageKey ?? ordinalAnchor;
        this.currentRun = {
          key: `${this.rt.dialect.eventKeyNamespace}${anchor}`,
          turnId: anchor,
          userMessageKey: userKey,
          // The message's own clock is the turn's start — the durable record of the same
          // instant the JSONL entry carries, so live and reload agree.
          startedAt: userStartedAt,
          ...this.takeHeldUsage(),
        };
        this.emit({ type: 'run-summary', ...this.currentRun, status: 'running', source: this.rt.dialect.eventSources.rpc });
        return;
      }
      case 'turn_start':
        // Advance the key namespace PER LLM TURN, not per agent RUN. agent_start fires once per run,
        // but a run can batch many turns (queued steer/follow-up) — incrementing on agent_start kept
        // the key constant so every reply's deltas collided and merged into one bubble (the same bug
        // the bridge fixed). turn_start IS forwarded over RPC stdout. See the bridge extension.
        this.turnSeq++;
        this.streamingAssistant = undefined;
        // The installed Pi loop emits this BEFORE the user message_start. Opening a fallback here
        // minted an orphan running summary, then message_start opened the real ordinal one. Wait
        // for that user event; a degraded stream falls back at its first assistant event instead.
        return;
      case 'message_end': {
        // The assistant message's END clock is the live analog of the JSONL entry's write
        // time — the only authoritative completion evidence. A terminal stopReason closes
        // the turn HERE, as the mapper closes on the entry, so a queued follow-up's next
        // turn never inherits the previous turn's span or usage.
        const m = ev.message;
        if (m?.role !== 'assistant') return;
        this.streamingAssistant = undefined;
        this.ensureCurrentRun();
        const currentRun = this.currentRun!;
        currentRun.lastAssistant = {
          stopReason: typeof m.stopReason === 'string' ? m.stopReason : undefined,
          errored: !!m.error,
          completedAt: nativeTimeMs(ev.timestamp) ?? Date.now(),
        };
        accumulatePiUsage(currentRun, m.usage);
        // `error` is provisional: OMP emits message_end(error) before
        // auto_retry_start. Closing here would mint a terminal footer for each
        // superseded attempt. agent_end or auto_retry_end(false) closes a real
        // final error; stop/aborted remain immediately terminal.
        if (m.stopReason === 'stop' || m.stopReason === 'aborted') this.closeCurrentRun();
        return;
      }
      case 'agent_end':
        if (this.stoppedYieldCloses && !this.streaming && ev.isTerminal !== false) {
          // omp's close of a yield Stop already ended. Ending the run again would repeat its idle
          // and stats, and drop the correlation of a prompt sent since Stop.
          this.stoppedYieldCloses = false;
          return;
        }
        this.streaming = false;
        this.toolArgs.clear(); // turn boundary — drop args of any tool-call whose result never arrived (abort/block)
        if (ev.isTerminal === false || this.retryActive) {
          // Pi/OMP ends each failed attempt before maintenance schedules the
          // automatic retry. This is not the user-turn boundary: preserve the
          // summary key, queued correlation, usage, and run clock. omp 19 also
          // yields a run this way while background work it started is pending
          // (`awaitingAsyncWork`, measured): it wakes itself when the work lands,
          // and the session file keeps changing until then.
          this.streaming = true;
          this.awaitingAsyncWork = ev.awaitingAsyncWork === true && !this.retryActive;
          this.emit(this.awaitingAsyncWork
            ? { type: 'status', status: 'running', detail: PI_AWAITING_ASYNC_WORK_DETAIL }
            : { type: 'status', status: 'running' });
          return;
        }
        this.finishRun(ev);
        return;
      case 'queue_update':
        this.noteOmpQueue(ev);
        return;
      case 'session_settled':
        // omp's "nothing is live, queued or scheduled" (measured after every terminal agent_end).
        // It only ends something here when a yielded run's background work finished without the
        // wake-up run that would have ended it (a job killed, or its result taken by another turn).
        if (this.stoppedYieldCloses && !this.streaming) {
          this.stoppedYieldCloses = false;
          return;
        }
        if (this.awaitingAsyncWork) this.finishRun(ev);
        return;
      case 'message_update': {
        const e = ev.assistantMessageEvent ?? {};
        this.ensureCurrentRun();
        this.currentRun!.sawAssistantActivity = true;
        // Pi gives no message.id, and the entry id is minted only when the session file persists the
        // message, so neither can key a delta. The partial message every update carries has the
        // timestamp the entry will keep, and the block index says which block the delta grows.
        const partial = ev.message ?? e.partial;
        if (e.type === 'text_delta') this.emit({ type: 'model-output', delta: e.delta, key: this.streamedBlockKey('text', e.contentIndex, partial) });
        else if (e.type === 'thinking_delta') this.emit({ type: 'thinking', delta: e.delta, key: this.streamedBlockKey('thinking', e.contentIndex, partial) });
        else if (e.type === 'toolcall_end' && e.toolCall) {
          const callId = e.toolCall.id ?? `t${this.turnSeq}`;
          if (e.toolCall.arguments !== undefined) this.toolArgs.set(callId, e.toolCall.arguments);
          const semantic = piToolSemantic(e.toolCall.name ?? 'tool', {
            args: e.toolCall.arguments,
            hasResult: false,
          });
          this.emit({
            type: 'tool-call',
            callId,
            toolName: e.toolCall.name ?? 'tool',
            toolClass: piToolDisplayClass(e.toolCall.name ?? 'tool'),
            args: e.toolCall.arguments,
            ...(semantic ? { semantic } : {}),
          });
        }
        return;
      }
      case 'tool_execution_end': {
        const text = contentToText(ev.result?.content);
        const callId = ev.toolCallId ?? '';
        const toolName = ev.toolName ?? 'tool';
        // Enrich with diff/additions/deletions/exitCode/truncated/path so Pi file-edits and shell
        // commands render the SAME chips as OpenCode (the shared tool-result-mapping fix), instead
        // of opaque text. Args (for the path) come from the originating tool-call we cached above.
        const parts = enrichPiToolResult(toolName, {
          text,
          details: ev.result?.details,
          isError: !!ev.isError,
          args: this.toolArgs.get(callId),
        });
        const semantic = piToolSemantic(toolName, {
          args: this.toolArgs.get(callId),
          details: ev.result?.details,
          text,
          isError: !!ev.isError,
          hasResult: true,
        });
        this.toolArgs.delete(callId);
        this.emit({ type: 'tool-result', callId, toolName, toolClass: piToolDisplayClass(toolName), ...(semantic ? { semantic } : {}), isError: !!ev.isError, result: text, ...parts });
        return;
      }
      case 'auto_retry_start': {
        // The API call hit a transient error (429 / overloaded / 5xx) and Pi is retrying. Keep the
        // turn 'running' and surface attempt + reason as a banner — parity with OpenCode's retry
        // (otherwise a rate-limited Pi turn just looks frozen). See docs rpc.md auto_retry_start.
        const reason = String(ev.errorMessage ?? 'transient API error').replace(/\s+/g, ' ').slice(0, 80);
        const detail = `Retrying ${ev.attempt ?? '?'}/${ev.maxAttempts ?? '?'} — ${reason}`;
        this.ensureCurrentRun();
        this.retryActive = true;
        const run = this.currentRun!;
        this.emit({
          type: 'run-summary',
          key: run.key,
          turnId: run.turnId,
          userMessageKey: run.userMessageKey,
          status: 'running',
          ...(run.startedAt == null ? {} : { startedAt: run.startedAt }),
          source: this.rt.dialect.eventSources.rpc,
        });
        this.emit({ type: 'status', status: 'running', detail });
        return;
      }
      case 'auto_retry_end': {
        // success → resume (clear the banner with a detail-less running status); exhausted → error.
        const wasRetryActive = this.retryActive;
        this.retryActive = false;
        if (ev.success === false) {
          this.ensureCurrentRun();
          const completedAt = nativeTimeMs(ev.timestamp) ?? Date.now();
          const last = this.currentRun!.lastAssistant;
          if (last) {
            last.stopReason = 'error';
            last.errored = true;
          } else {
            this.currentRun!.lastAssistant = {
              stopReason: 'error',
              errored: true,
              completedAt,
            };
          }
          this.emit({ type: 'error', message: `API retry gave up: ${String(ev.finalError ?? 'all attempts failed').split('\n')[0]?.slice(0, 180)}` });
          this.closeCurrentRun(completedAt);
        } else if (wasRetryActive && this.currentRun) {
          this.emit({ type: 'status', status: 'running' });
        }
        return;
      }
      case 'compaction_start':
        this.emit({ type: 'status', status: 'running', detail: 'Compacting conversation…' });
        return;
      case 'compaction_end':
        // History was rewritten — reload it for every client (vanishes the compacted turns).
        this.emit({ type: 'status', status: this.streaming ? 'running' : 'idle' });
        this.emit({ type: 'history-reset' });
        return;
      case 'extension_ui_request': {
        // confirm → a yes/no permission card; select → an interactive question card so the user's
        // ACTUAL choice is sent back (previously select collapsed to options[0] on approve).
        if (ev.method === 'confirm') {
          this.pendingUi.set(ev.id, { method: 'confirm', options: ev.options, duringRun: this.streaming });
          // Deliberately no `options`: a confirm is a one-shot yes/no with no session scope to
          // grant, so the client's approve/reject default is the whole vocabulary here (the
          // bridged tool-approval card in bridge.ts is the path that advertises approve-session).
          this.emit({ type: 'permission-request', requestId: ev.id, title: ev.title ?? 'Confirm?', detail: ev.message });
        } else if (ev.method === 'select') {
          this.pendingUi.set(ev.id, { method: 'select', options: ev.options, duringRun: this.streaming });
          this.emit({
            type: 'question-request',
            requestId: ev.id,
            questions: [
              { question: ev.message ?? ev.title ?? 'Choose', header: ev.title, options: (ev.options ?? []).map((o: string) => ({ label: o })) },
            ],
          });
        } else if (ev.method === 'input' || ev.method === 'editor') {
          // A free-text dialog (single-line input / multi-line editor). Surface as a question with NO
          // preset options so the app shows a text field; the user's text returns as the `value`.
          // WITHOUT this branch these methods fell through and Pi blocked FOREVER waiting for an
          // extension_ui_response (the resume-adapter hang). See docs deep-source-audit [pi/medium].
          this.pendingUi.set(ev.id, { method: ev.method, duringRun: this.streaming });
          this.emit({
            type: 'question-request',
            requestId: ev.id,
            questions: [{ question: ev.message ?? ev.title ?? 'Enter a value', header: ev.title, options: [] }],
          });
        } else if (ev.method === 'form') {
          // omp's HTML form (its native `ask` tool, or an extension's formDialog): one question per
          // control on the existing card. A form the card cannot carry faithfully is cancelled like
          // any dialog this build cannot answer.
          const form = parsePiFormDialog(ev.html);
          if (!form) {
            this.write({ type: 'extension_ui_response', id: ev.id, cancelled: true });
            this.emit({ type: 'event', name: 'dialog-skipped', payload: { method: ev.method } });
            return;
          }
          this.pendingUi.set(ev.id, { method: 'form', form, duringRun: this.streaming });
          this.emit({ type: 'question-request', requestId: ev.id, questions: piFormQuestions(form) });
        } else if (ev.method === 'cancel') {
          // omp stopped waiting on one of its dialogs (its timeout, or the run's abort) and says
          // which: close that card. It is not a dialog, so it is never answered.
          if (typeof ev.targetId === 'string') this.releasePendingUi(ev.targetId);
          return;
        } else if (FIRE_AND_FORGET_UI.has(ev.method)) {
          // Fire-and-forget UI call (notify/setStatus/…), NOT a blocking dialog — Pi awaits no
          // response, so don't reply; replying would be needless wire traffic.
          return;
        } else {
          // Unknown BLOCKING dialog method (Pi version drift): we can't answer it correctly, so cancel
          // NOW rather than hang the turn indefinitely. The catch-all is the durable anti-hang guard.
          this.write({ type: 'extension_ui_response', id: ev.id, cancelled: true });
          this.emit({ type: 'event', name: 'dialog-skipped', payload: { method: ev.method } });
        }
        return;
      }
      case 'extension_error':
        this.emit({ type: 'error', message: String(ev.error ?? 'extension error') });
        return;
      default:
        return;
    }
  }

  async getHistory(): Promise<AgentMessage[]> {
    // Prefer the session FILE: it is the durable causal record. Its entry ids
    // key every row identically to Observe and across reloads (get_messages
    // returns bare messages, which forced positional h<n> keys that re-key the
    // whole transcript on every mode switch), and its entry envelopes carry
    // write-time clocks — the only authoritative completion evidence a
    // history read has. RPC state remains the fallback for a file that cannot
    // be read; its summaries then carry no completion clock rather than one
    // inferred from adjacent message timestamps.
    try {
      const raw = readRegularFileSync(this.sessionPath, 'utf8');
      if (raw.trim()) {
        this.userEchoes?.bind(fileHistorySourceIdentity(this.sessionPath));
        const history = mapPiJsonlText(raw, 0, this.rt.dialect, this.userEchoes?.assigner());
        // A file with no message entries yet (a fresh session header, or a runtime
        // that has not flushed) proves nothing — let RPC state answer instead.
        if (history.length > 0) {
          history.push(...await this.sessionStatsMessages());
          return history;
        }
      }
    } catch {
      /* unreadable session file → RPC fallback below */
    }
    const resp = await this.rpc({ type: 'get_messages' });
    const msgs: any[] = resp?.data?.messages ?? [];
    // First pass: collect tool-call args by id so a toolResult further down can recover its file path
    // (the path lives on the originating tool call, not the result) — mirrors the live toolArgs cache.
    const argsByCallId = new Map<string, any>();
    for (const m of msgs)
      if (m?.role === 'assistant' && Array.isArray(m.content))
        for (const c of m.content) if (c?.type === 'toolCall' && c.id != null) argsByCallId.set(String(c.id), c.arguments);
    const history = mapPiMessages(
      msgs.map((message, index) => ({
        message,
        index,
        keyBase: message?.id != null ? String(message.id) : `h${index}`,
        messageAt: nativeTimeMs(message?.timestamp),
      })),
      argsByCallId,
      true,
      undefined,
      this.rt.dialect,
    );
    history.push(...await this.sessionStatsMessages());
    return history;
  }

  getHistorySourceIdentity(): HistorySourceIdentity | undefined {
    const identity = fileHistorySourceIdentity(this.sessionPath);
    // Rows keyed through the registry exist only under it: a replacement registry, or a dropped
    // correlation, hands entries back their entry-id keys, which rewrites rows already served. The
    // token names both, so no cache or cursor spans that change.
    return identity && this.userEchoes
      ? { ...identity, rewriteToken: `${identity.rewriteToken ?? ''}:echo${this.userEchoes.token}` }
      : identity;
  }

  /**
   * The session's stats, which carry the ONLY source of this agent's
   * `contextUsage` pair — there is no durable transcript record to re-derive it
   * from, unlike Grok, which maps it from its own records.
   *
   * Three ways to answer `[]`, and until now no way to tell them apart from a
   * session that genuinely has no stats. That silence is why one failing
   * `contextUsageReDerived` claim sat unattributed: history appends whatever
   * this returns, so a refused RPC and an empty result produce an identical
   * transcript. Each path now says which one it was.
   *
   * Reported once per connection per reason. A read-only replay with no live
   * agent to answer may legitimately fail on every history read, and a line per
   * read would be noise — the failure mode that gets a diagnostic ignored
   * exactly when it matters.
   */
  private async sessionStatsMessages(): Promise<AgentMessage[]> {
    const report = (reason: string): [] => {
      if (!this.statsUnavailableReported.has(reason)) {
        this.statsUnavailableReported.add(reason);
        console.warn(
          `[pi-engine] session stats unavailable (${reason}); this session's contextUsage pair is `
            + 'absent from history and cannot be re-derived',
        );
      }
      return [];
    };
    try {
      const resp = await this.rpc({ type: 'get_session_stats' });
      if (resp?.success !== true) return report('rpc-unsuccessful');
      if (!resp.data) return report('rpc-returned-no-data');
      const messages = mapPiSessionStats(resp.data);
      // Stats arrived but carried no usable used/max pair. A different fact from
      // the RPC failing, and the one that would mean the gap is upstream in the
      // agent rather than in reaching it.
      if (!messages.some((message) =>
        message.type === 'metadata-update' && message.key === 'contextUsage')) {
        report('stats-carried-no-context-usage');
      }
      return messages;
    } catch (error) {
      return report(`rpc-threw:${error instanceof Error ? error.name : 'unknown'}`);
    }
  }

  private async emitSessionStats(): Promise<void> {
    for (const message of await this.sessionStatsMessages()) this.emit(message);
  }

  /** Keep what a native state says about thinking levels: omp lists the current model's selectors
   *  in every state, so the picker needs no read of its own. */
  private noteThinkingState(state: any): void {
    const catalog = piThinkingCatalog(state);
    if (catalog.selectors) this.thinkingSelectors = catalog.selectors;
    const model = piCurrentModelFromNative(state?.model);
    if (model && catalog.current) this.thinkingCatalog = { model: piModelKey(model), catalog };
  }

  /** The levels for the picker without a state read: omp's from its last state, else its selectors
   *  beside each model's efforts; Pi's from one `get_available_thinking_levels` per current model.
   *  A build without that command answers once, without an id, and is not asked again. */
  private async pickerThinkingCatalog(): Promise<PiThinkingCatalog> {
    const current = this.info.currentModel;
    if (!current?.modelID) return this.thinkingSelectors ? { selectors: this.thinkingSelectors } : {};
    const key = piModelKey(current);
    if (this.thinkingCatalog?.model === key) return this.thinkingCatalog.catalog;
    if (this.thinkingSelectors) return { selectors: this.thinkingSelectors };
    if (this.thinkingLevelsRefused) return {};
    const answer = await this.rpc({ type: 'get_available_thinking_levels' });
    if (answer?.success !== true) {
      if (!answer?.timeout) this.thinkingLevelsRefused = true;
      return {};
    }
    // The answer is for the runtime's current model, which this selection mirrors.
    const catalog = piThinkingCatalog({ model: { provider: current.providerID, id: current.modelID } }, answer.data?.levels);
    if (this.info.currentModel === current) this.thinkingCatalog = { model: key, catalog };
    return catalog;
  }

  /** Make the broker's advertised selection match one acknowledged native Pi state. */
  private publishNativeModelState(state: any): boolean {
    const currentModel = piCurrentModelFromNative(state?.model, piThinkingSelector(state));
    if (!currentModel) return false;
    this.modelStateUncertain = false;
    this.info.currentModel = currentModel;
    const label = state?.model?.name ?? state?.model?.label ?? state?.model?.id ?? state?.model?.modelID;
    if (typeof label === 'string' && label) this.info.model = label;
    this.emit({
      type: 'metadata-update',
      key: 'sessionInfo',
      value: { currentModel, ...(this.info.model ? { model: this.info.model } : {}) },
    });
    return true;
  }

  /** Gate prompt delivery after an unreconciled partial switch. Recovery happens before the
   *  optimistic bubble/FIFO entry is created, so a refused retry cannot poison turn identity. */
  private async ensureNativeModelStateKnown(): Promise<void> {
    if (!this.modelStateUncertain) return;
    const actualResp = await this.rpc({ type: 'get_state' });
    if (actualResp?.success === true && this.publishNativeModelState(actualResp.data)) return;
    const detail = actualResp?.error ?? `${this.rt.dialect.displayName} get_state did not return a valid model selection.`;
    throw new Error(`${this.rt.dialect.displayName} model state is uncertain; prompt delivery is blocked: ${detail}`);
  }

  /** A thinking-level rejection happens after Pi has already accepted set_model. Restore both
   *  pieces of the previous native selection. If either rollback command is rejected/ambiguous,
   *  read Pi's actual state and advertise that instead of guessing which mutation took effect. */
  private async restoreNativeModelState(previousState: any): Promise<void> {
    const previousModel = piCurrentModelFromNative(previousState?.model, piThinkingSelector(previousState));
    if (!previousModel) throw new Error(`${this.rt.dialect.displayName} model rollback has no valid previous model.`);
    const modelResp = await this.rpc({
      type: 'set_model',
      provider: previousModel.providerID,
      modelId: previousModel.modelID,
    });
    const previousEffort = piThinkingSelector(previousState) ?? normalizePiThinkingLevel(previousModel.reasoningEffort);
    if (!previousEffort) throw new Error(`${this.rt.dialect.displayName} model rollback has no valid previous thinking level.`);
    const effortResp = await this.rpc({ type: 'set_thinking_level', level: previousEffort });
    if (modelResp?.success === true && effortResp?.success === true) {
      this.publishNativeModelState(previousState);
      return;
    }

    this.modelStateUncertain = true;
    const actualResp = await this.rpc({ type: 'get_state' });
    if (actualResp?.success === true && this.publishNativeModelState(actualResp.data)) return;
    throw new Error(actualResp?.error ?? `${this.rt.dialect.displayName} get_state failed after model rollback failed.`);
  }

  private async applyModelOverride(model: PromptInput['model'] | undefined): Promise<void> {
    if (!model?.modelID) return;
    const effort = normalizePiThinkingLevel(model.reasoningEffort);
    // Snapshot native state, not merely `info`, because set_model and set_thinking_level are two
    // separate mutations and the second can fail after the first has already taken effect.
    const previousResp = await this.rpc({ type: 'get_state' });
    const previousModel = piCurrentModelFromNative(
      previousResp?.data?.model,
      piThinkingSelector(previousResp?.data),
    );
    if (previousResp?.success !== true || !previousModel) {
      throw new Error(previousResp?.error ?? `${this.rt.dialect.displayName} get_state failed before model override.`);
    }
    const previousEffort = piThinkingSelector(previousResp.data) ?? normalizePiThinkingLevel(previousModel.reasoningEffort);
    // Already on it: switching would change nothing but append a model entry to the session file.
    if (
      previousModel.providerID === model.providerID
      && previousModel.modelID === model.modelID
      && (!effort || previousEffort === effort)
    ) {
      this.info.currentModel = previousModel;
      return;
    }
    if (effort && !previousEffort) {
      throw new Error(`${this.rt.dialect.displayName} get_state returned no rollback-safe thinking level.`);
    }
    const modelResp = await this.rpc({ type: 'set_model', provider: model.providerID, modelId: model.modelID });
    if (modelResp?.success !== true) {
      throw new Error(modelResp?.error ?? `${this.rt.dialect.displayName} set_model failed.`);
    }
    if (effort) {
      // Only an omp that lists `auto` for the selected model takes it; anything else is refused
      // here, as a level the runtime rejected, and the previous selection is restored.
      const autoRefused = effort === 'auto' && !piOffersAutoThinking((await this.rpc({ type: 'get_state' }))?.data);
      const effortResp = autoRefused
        ? { success: false, error: `${this.rt.dialect.displayName} does not offer the auto thinking level for this model.` }
        : await this.rpc({ type: 'set_thinking_level', level: effort });
      if (effortResp?.success !== true) {
        const failure = effortResp?.error ?? `${this.rt.dialect.displayName} set_thinking_level failed.`;
        // Native Pi may already be on the requested model. Block concurrent/later delivery until
        // rollback or reconciliation below establishes and publishes one authoritative selection.
        this.modelStateUncertain = true;
        try {
          await this.restoreNativeModelState(previousResp.data);
        } catch (rollbackError) {
          const rollbackDetail = rollbackError instanceof Error
            ? rollbackError.message
            : String(rollbackError);
          throw new Error(`${failure} ${rollbackDetail}`);
        }
        throw new Error(failure);
      }
    }
    // Publish the requested selection only after every required Pi mutation is acknowledged.
    // A partial/failed switch must neither masquerade as active nor allow its prompt to run.
    this.info.currentModel = piCurrentModelFromNative(modelResp?.data, effort) ?? {
      providerID: model.providerID,
      modelID: model.modelID,
      ...(effort ? { reasoningEffort: effort } : {}),
    };
  }

  private serializePromptDelivery(operation: () => Promise<void>): Promise<void> {
    const result = this.promptDeliveryTail.then(operation);
    // Keep the tail fulfilled even when one prompt is rejected, or every later prompt would inherit
    // the rejection without entering its own critical section.
    this.promptDeliveryTail = result.catch(() => {});
    return result;
  }

  async sendPrompt(input: PromptInput): Promise<void> {
    if (this.closed) throw new Error(`${this.rt.dialect.displayName} Drive connection is closed.`);
    return this.serializePromptDelivery(() => this.sendPromptCritical(input));
  }

  private async sendPromptCritical(input: PromptInput): Promise<void> {
    // A caller can enqueue behind another prompt before that first prompt fails closed. Admission
    // must be checked again when this serialized critical section actually begins, or the queued
    // caller can emit a phantom optimistic row against an already-ended child.
    if (this.closed) throw new Error(`${this.rt.dialect.displayName} Drive connection is closed.`);
    let text = input.text;
    // Attachments: write each to the workspace inbox and reference them by ABSOLUTE path in THIS
    // turn (multi-file + file+prompt) — the same universal path as OpenCode.
    if (input.files?.length) {
      const refs = input.files.map((f) => {
        const abs = this.writeInboxFile(f);
        return `- ${f.name} (${f.mimeType}) → \`${abs}\``;
      });
      const note = `Attached file(s) — read them from these paths:\n${refs.join('\n')}`;
      text = text.trim() ? `${text}\n\n${note}` : note;
    }
    // Ignore a truly empty prompt (no text, no images, no files) — it spawns a wasted no-op turn.
    if (!text.trim() && !(input.images?.length)) return;
    // A previous partial model switch may have left native Pi on an unknown selection. Reconcile
    // before creating the optimistic bubble; if state is still unavailable, this prompt is refused.
    await this.ensureNativeModelStateKnown();
    if (this.closed) throw new Error(`${this.rt.dialect.displayName} Drive connection is closed.`);
    await this.assertSessionFileOwned();
    // Pi (unlike OpenCode) emits NO event echoing the user's own prompt, so the app would never
    // show the message you just sent until a reattach reloads history. Echo it optimistically so
    // it renders immediately (and so the queued-bubble reconcile in the app has something to adopt).
    // Key it (stable per prompt, not random) so the app's keyed dedupe path behaves like OpenCode's.
    // The namespace must NOT collide with the bridge extension's `u<n>` counter: after a terminal
    // bridge adopts this session, the bridge's next live user key can equal a `u<n>` this echo
    // already used — the app then upserts the TUI-typed message INTO the old bubble and the user
    // message silently never appears (issues-part2 item 3 refinement: same-text "hi" repro).
    const sentAt = Date.now();
    // OMP's RPC runtime loads the broker-owned extension command below, allowing the native
    // transcript to retain exact correlation. Keep upstream Pi on its measured plain-prompt RPC
    // path until that runtime's command interception is separately proved.
    const durableRpcCorrelation = this.rt.dialect.toolId === 'omp';
    const images = (input.images ?? []).map((i) => ({ type: 'image', data: i.data, mimeType: i.mimeType }));
    const userKey = durableRpcCorrelation
      ? `${PI_REMOTE_USER_KEY_PREFIX}${randomUUID()}`
      : `u:sent:${++this.userSeq}`;
    // Before Pi can have written the entry: its history copy must take this key (see the registry).
    if (!durableRpcCorrelation) this.recordUserEcho(userKey, text, input.clientMessageId);
    this.lastUserMessageKey = userKey;
    // Consumed FIFO by the user message_start this prompt produces — queued steers are
    // delivered in send order, and each turn's summary must link to ITS echo bubble.
    this.pendingUserTurns.push(userKey);
    this.pendingUserEchoes.set(userKey, {
      text,
      sentAt,
      ...(input.clientMessageId ? { clientKey: input.clientMessageId } : {}),
      ...(images.length ? { imageCount: images.length } : {}),
    });
    this.emit({
      type: 'user-message',
      text,
      key: userKey,
      turnId: userKey,
      sentAt,
      ...(input.clientMessageId ? { clientKey: input.clientMessageId } : {}),
      ...(images.length ? { imageCount: images.length } : {}),
      queued: true,
    });
    // Per-prompt model override happens before prompt delivery. If it fails, this optimistic key
    // has no future message_start and must leave the FIFO now or it will be assigned to the next
    // successful prompt's summary.
    try {
      await this.applyModelOverride(input.model);
    } catch (error) {
      this.removePendingUserTurn(userKey);
      throw error;
    }
    const cmd: Record<string, unknown> = durableRpcCorrelation
      ? {
          type: 'prompt',
          message: `/${PI_RPC_COLLAB_PROMPT_COMMAND} ${Buffer.from(JSON.stringify({
            text,
            messageKey: userKey,
            sentAt,
            ...(input.clientMessageId ? { clientKey: input.clientMessageId } : {}),
            ...(images.length ? { images } : {}),
          }), 'utf8').toString('base64url')}`,
        }
      : { type: 'prompt', message: text, ...(images.length ? { images } : {}) };
    // Pi acknowledges prompt before publishing agent_start. A prior admitted
    // prompt still waiting for message_start already owns that native run.
    const streamingAtDelivery = this.streaming || this.pendingUserTurns.length > 1;
    if (streamingAtDelivery) cmd.streamingBehavior = 'steer';
    const nativeAck = durableRpcCorrelation
      ? this.awaitNativePromptAck(userKey, ompNativePromptAckDeadlineMs(streamingAtDelivery))
      : undefined;
    // Native OMP can reject extension delivery after its prompt RPC has already ACKed. Attach a
    // handler immediately so an early rejection is retained while that RPC response is in flight.
    if (nativeAck) void nativeAck.catch(() => {});
    let resp: any;
    try {
      resp = await this.rpc(cmd);
    } catch (error) {
      this.removePendingUserTurn(userKey);
      this.pendingNativePromptAcks.get(userKey)?.reject(
        new Error('OMP prompt transport failed before native persistence.'),
      );
      if (durableRpcCorrelation) await this.close();
      throw error;
    }
    if (resp && resp.success === false && !resp.timeout) {
      // An explicit rejection proves Pi did not accept this prompt. A timeout is deliberately
      // different: delivery is ambiguous, so retain the key for a possible later message_start.
      this.removePendingUserTurn(userKey);
      this.pendingNativePromptAcks.get(userKey)?.reject(
        new Error('OMP rejected the broker prompt before native persistence.'),
      );
      throw new Error(resp.error ?? `${this.rt.dialect.toolId} prompt rejected`);
    }
    if (durableRpcCorrelation && resp?.timeout) {
      const failure = new Error('OMP prompt delivery became ambiguous; the Drive connection was closed.');
      this.pendingNativePromptAcks.get(userKey)?.reject(failure);
      this.removePendingUserTurn(userKey);
      await this.close();
      throw failure;
    }
    if (nativeAck) {
      try {
        await nativeAck;
      } catch (error) {
        this.removePendingUserTurn(userKey);
        await this.close();
        throw error;
      }
    }
  }

  /** Universal file delivery (same as OpenCode): a bare upload is a prompt carrying one attachment. */
  async sendFile(file: FileInput): Promise<void> {
    await this.sendPrompt({ text: '', files: [file] });
  }

  /** Write an uploaded file into `<cwd>/.cosyncing/inbox`, uniquifying on collision; returns the
   *  ABSOLUTE path written (relative refs get mis-resolved by models), or null if no cwd / failure. */
  private writeInboxFile(file: FileInput): string {
    if (!this.cwd) throw new Error(`${this.rt.dialect.displayName} attachment delivery requires a workspace.`);
    const inbox = resolve(this.cwd, PRODUCT_IDENTITY.repositoryDirectoryName, 'inbox');
    if (file.brokerPath) {
      const brokerPath = resolve(file.brokerPath);
      if (dirname(brokerPath) !== inbox || !existsSync(brokerPath)) {
        throw new Error(`${this.rt.dialect.displayName} rejected an untrusted broker attachment path.`);
      }
      return brokerPath;
    }
    if (typeof file.data !== 'string') {
      throw new Error(`${this.rt.dialect.displayName} attachment bytes are missing.`);
    }
    try {
      mkdirSync(inbox, { recursive: true });
      const base = sanitizeFileName(file.name);
      let safe = base;
      if (existsSync(join(inbox, safe))) {
        const ext = extname(base);
        const stem = ext ? base.slice(0, -ext.length) : base;
        let n = 2;
        while (existsSync(join(inbox, `${stem}-${n}${ext}`))) n++;
        safe = `${stem}-${n}${ext}`;
      }
      const abs = join(inbox, safe);
      writeFileSync(abs, Buffer.from(file.data, 'base64'));
      return abs;
    } catch (error) {
      throw new Error(`${this.rt.dialect.displayName} could not materialize attachment ${file.name}: ${String(error)}`);
    }
  }

  async respondPermission(requestId: string, decision: PermissionDecision): Promise<void> {
    if (decision === 'approve-rule') {
      throw new Error(`${this.rt.dialect.displayName} does not support persistent approval rules through this connection`);
    }
    const ui = this.pendingUi.get(requestId);
    // Never asked, or already answered by any client: Pi waits on nothing under this id.
    if (!ui) {
      throw new ControlRefusedError(
        `${this.rt.dialect.displayName} permission ${requestId} is not pending.`,
        'request-not-pending',
      );
    }
    // An approval of a form carries no values: the form goes back with its own defaults, and only
    // when omp would accept them; otherwise the dialog stays open for an answer.
    const defaults = decision !== 'reject' && ui.form ? piFormAnswer(ui.form, undefined) : undefined;
    if (defaults && !defaults.ok) {
      throw new Error(`${this.rt.dialect.displayName} form needs an answer: ${defaults.problem}`);
    }
    this.pendingUi.delete(requestId);
    if (decision === 'reject') {
      this.write({ type: 'extension_ui_response', id: requestId, cancelled: true });
    } else if (defaults?.ok) {
      this.write({ type: 'extension_ui_response', id: requestId, data: defaults.data });
    } else if (ui.method === 'confirm') {
      this.write({ type: 'extension_ui_response', id: requestId, confirmed: true });
    } else {
      this.write({ type: 'extension_ui_response', id: requestId, value: ui.options?.[0] ?? 'yes' });
    }
    this.emit({ type: 'permission-resolved', requestId, decision });
  }

  /** The question dialog Pi waits on under this id. Never asked, already answered by any client,
   *  withdrawn with its run, or a confirm (a permission, answered as one): refused, never acked. */
  private pendingQuestion(requestId: string): PiPendingUi {
    const ui = this.pendingUi.get(requestId);
    if (!ui || ui.method === 'confirm') {
      throw new ControlRefusedError(
        `${this.rt.dialect.displayName} question ${requestId} is not pending.`,
        'request-not-pending',
      );
    }
    return ui;
  }

  /** Answer a `select` dialog with the user's ACTUAL choice (was: always options[0]), or an omp
   *  `form` with one value per control, in the shape omp validates.
   *
   *  A form answer omp would refuse (`required`, a length or range, an email or URL shape, and a
   *  `pattern` where that check is cheap; see form-dialog.ts) is never sent: omp rejects the
   *  extension's whole dialog on one, after the card would already show it answered. It is
   *  refused here instead, before anything changes, so the card stays open. That refusal is a
   *  plain error (a `CLIENT_MESSAGE_FAILED` nack): neither ControlRefusedError reason fits, since
   *  the request IS pending and answering IS supported. */
  async answerQuestion(requestId: string, answers: string[][]): Promise<void> {
    const ui = this.pendingQuestion(requestId);
    if (ui.form) {
      const answer = piFormAnswer(ui.form, answers);
      if (!answer.ok) throw new Error(`${this.rt.dialect.displayName} form answer not accepted: ${answer.problem}`);
      this.pendingUi.delete(requestId);
      this.write({ type: 'extension_ui_response', id: requestId, data: answer.data });
      this.emit({ type: 'question-resolved', requestId });
      return;
    }
    this.pendingUi.delete(requestId);
    const choice = answers?.[0]?.[0];
    this.write({ type: 'extension_ui_response', id: requestId, value: choice ?? ui.options?.[0] ?? '' });
    this.emit({ type: 'question-resolved', requestId });
  }

  async rejectQuestion(requestId: string): Promise<void> {
    this.pendingQuestion(requestId);
    this.pendingUi.delete(requestId);
    this.write({ type: 'extension_ui_response', id: requestId, cancelled: true });
    this.emit({ type: 'question-resolved', requestId });
  }

  /** Built-in RPC actions + the tool's OWN commands (prompt templates, skills, extension commands)
   *  from the dialect's get-commands RPC (`get_commands` on pi, `get_available_commands` on omp) —
   *  these are exactly the slash commands the user defined; previously NONE were reachable (we
   *  surfaced only 'stop'), which is why Pi looked far thinner than OpenCode. */
  async listCommands(): Promise<SlashCommand[]> {
    const builtins: SlashCommand[] = [
      { name: 'stop', description: 'Stop the running turn', kind: 'action' },
      { name: 'compact', description: 'Compact / summarize the conversation', kind: 'action' },
    ];
    let dynamic: SlashCommand[] = [];
    try {
      const resp = await this.rpc({ type: this.rt.dialect.rpcAliases.getCommands });
      const cmds: any[] = resp?.data?.commands ?? [];
      dynamic = cmds
        .filter((c) => c?.name
          && c.name !== PI_RPC_COLLAB_PROMPT_COMMAND
          && /^[\w:-]+$/.test(c.name))
        .map((c) => ({ name: c.name, description: c.description, kind: 'prompt' as const }));
    } catch {
      /* commands unavailable */
    }
    return [...builtins, ...dynamic];
  }

  /** Run a command: built-in RPC actions, else a user template/skill/extension command — which Pi
   *  invokes by sending '/name' as a prompt (rpc.md get_commands). */
  async runCommand(name: string, args?: string, input?: CommandInput): Promise<CommandResult | void> {
    if (name === 'stop' || name === 'abort') {
      const yielded = this.awaitingAsyncWork;
      this.write({ type: 'abort' });
      // The run's dialogs end with it: one Pi tied to the run is already settled, and one it was
      // not would hold the stopped run open until someone answered it.
      this.withdrawPendingUi((ui) => ui.duringRun);
      // A run yielded to background work ends here, at once. omp 19.1.0's source shows the rest:
      // the abort sets `autoResumeSuppressed`, so no wake-up run follows, and only once the abort
      // has unwound does omp close the run with its stored agent_end (terminal) and
      // session_settled. That close ends nothing here any more (see `stoppedYieldCloses`).
      if (yielded) {
        this.finishRun({});
        this.stoppedYieldCloses = true;
      }
      return { notice: 'Stopped the turn.' };
    }
    if (this.closed) throw new Error(`${this.rt.dialect.displayName} Drive connection is closed.`);
    await this.assertSessionFileOwned();
    if (name === 'compact') {
      this.write({ type: 'compact', ...(args ? { customInstructions: args } : {}) });
      return { notice: 'Compacting the conversation…' };
    }
    // A dynamic command (template/skill/extension): deliver as a prompt that Pi expands.
    await this.applyModelOverride(input?.model);
    const message = '/' + name + (args ? ' ' + args : '');
    const cmd: Record<string, unknown> = { type: 'prompt', message };
    if (this.streaming) cmd.streamingBehavior = 'steer';
    // Its user row is announced by the run it starts; until Pi answers, the file is not between turns.
    this.commandDeliveries += 1;
    let resp: any;
    try {
      resp = await this.rpc(cmd);
    } finally {
      this.commandDeliveries -= 1;
    }
    if (resp && resp.success === false && !resp.timeout) throw new Error(resp.error ?? `${this.rt.dialect.toolId} command /${name} rejected`);
  }

  /** Pi's configured models (rpc:get_available_models) → the app's model picker. Fulfils the
   *  long-advertised supportsModelSwitch capability that previously had no list and no switch path. */
  async listModels(): Promise<ModelOption[]> {
    try {
      const resp = await this.rpc({ type: 'get_available_models' });
      const models: any[] = Array.isArray(resp?.data?.models)
        ? resp.data.models.slice(0, PI_MAX_MODEL_OPTIONS)
        : [];
      const catalog = await this.pickerThinkingCatalog();
      return models
        .map((m) => piModelOption(m, this.info.currentModel?.reasoningEffort, catalog))
        .filter((m): m is ModelOption => !!m);
    } catch {
      return [];
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.guardTimer) clearTimeout(this.guardTimer);
    this.guardTimer = undefined;
    for (const watcher of this.guardWatchers.splice(0)) {
      try { watcher.close(); } catch { /* best effort */ }
    }
    for (const pending of this.pendingNativePromptAcks.values()) {
      pending.reject(new Error(`${this.rt.dialect.displayName} Drive connection closed before prompt persistence.`));
    }
    this.pendingNativePromptAcks.clear();
    this.ompQueuedPromptKeys.clear();
    try {
      this.write({ type: 'abort' });
    } catch {
      /* ignore */
    }
    // The abort drops what Pi had queued, so a prompt that never started never gets an entry; a
    // later connection's prompt must not inherit its key.
    this.retirePendingUserTurns();
    this.handlers.clear();
    this.toolArgs.clear();
    // Not `kill()`: on Windows that would leave the Pi this connection started running forever.
    if (this.proc) await endPiChild(this.proc);
  }
}

class PiObserveConnection implements SessionConnection {
  private readonly handlers = new Set<AgentMessageHandler>();
  /** File watcher carries ordinary append events; directory watcher survives atomic replacement. */
  private watcher?: FSWatcher;
  private directoryWatcher?: FSWatcher;
  private closed = false;
  /** Invalidates delayed tail reads when a watcher is re-armed or the connection closes. */
  private watchGeneration = 0;
  private offset = 0;
  private lineIndex = 0;
  private tailBuffer = '';
  private primed = false;
  private historySourceId?: string;
  private rewriteToken?: string;
  private lastEntryId?: string;
  private readonly correlationMessageKeys = new Set<string>();
  private readonly correlationClientKeys = new Set<string>();
  /** Open-turn evidence threaded across tail windows, so a turn whose prompt
   *  arrived in one read and whose final entry arrives in a later one closes
   *  with the SAME summary a whole-file reload computes. */
  private turnCarry: PiJsonlTurnCarry = {};
  /** The last Drive echo key an entry this connection read took (see {@link PiUserEchoRegistry}),
   *  so a tail window goes on from the correlations its earlier reads left. */
  private echoCursor?: string;

  constructor(
    private readonly rt: PiDialectRuntime,
    private readonly sessionPath: string,
    private readonly cwd: string | undefined,
    readonly info: SessionInfo,
    /** The adapter's Drive echo correlations for this file, when a Drive connection made any. */
    private readonly userEchoes: () => PiUserEchoRegistry | undefined = () => undefined,
  ) {}

  subscribe(handler: AgentMessageHandler): Unsubscribe {
    this.handlers.add(handler);
    if (this.primed) this.startWatch();
    return () => this.handlers.delete(handler);
  }

  private emit(m: AgentMessage): void {
    for (const h of this.handlers) {
      try {
        h(m);
      } catch {
        /* isolate */
      }
    }
  }

  /** Seed the ownership/correlation claims from the same active branch a full replay maps. */
  private seedTranscriptState(raw: string, identity: HistorySourceIdentity): void {
    this.historySourceId = identity.sourceId;
    this.rewriteToken = identity.rewriteToken;
    this.lastEntryId = undefined;
    this.correlationMessageKeys.clear();
    this.correlationClientKeys.clear();
    this.echoCursor = undefined;
    const registry = this.userEchoes();
    registry?.bind(identity);
    // The plain user entries a full replay asks for an echo key, asked in the same order.
    const assign = registry?.assigner(undefined, (key) => { this.echoCursor = key; });
    const rows = activePiJsonlRows(parsePiJsonlRows(raw.split('\n')));
    for (const row of rows) {
      if (typeof row.obj?.id === 'string' && row.obj.id) this.lastEntryId = row.obj.id;
      const message = piJsonlRowMessage(row.obj);
      if (assign && message?.role === 'user') assign(row.index, contentToText(message.content));
      const correlation = piCollabPromptCorrelation(message);
      if (!correlation) continue;
      this.correlationMessageKeys.add(correlation.messageKey);
      if (correlation.clientKey) this.correlationClientKeys.add(correlation.clientKey);
    }
  }

  private resetToSnapshot(snapshot: PiHistoryFileSnapshot): void {
    if (this.closed) return;
    const raw = snapshot.buffer.toString('utf8');
    this.offset = snapshot.buffer.length;
    this.tailBuffer = '';
    this.lineIndex = countJsonlLines(raw);
    // The reset itself does not replay rows through the incremental mapper. Seed its next ordinal
    // from the replacement so an append that lands before the broker requests the full replay still
    // receives the same turn identity that the later replay will assign.
    this.turnCarry = { nextUserOrdinal: countPiJsonlUserMessages(raw) };
    this.seedTranscriptState(raw, snapshot.identity);
    // `fs.watch(file)` remains attached to the retired inode. Re-arm it on the newly installed
    // path before publishing reset, then reread once to close the snapshot-to-watch race.
    this.watchGeneration++;
    this.watcher?.close();
    this.watcher = undefined;
    this.startFileWatch();
    this.scheduleTailRead(0);
    this.emit({ type: 'history-reset' });
  }

  async getHistory(): Promise<AgentMessage[]> {
    this.primed = true;
    // Establish the watch first: if an atomic replacement lands after the coherent snapshot's final
    // path/inode check, its rename event schedules a reset instead of leaving the old snapshot stuck.
    this.startWatch();
    const snapshot = readPiHistoryFileSnapshot(this.sessionPath);
    const raw = snapshot.buffer.toString('utf8');
    this.offset = snapshot.buffer.length;
    this.lineIndex = countJsonlLines(raw);
    this.turnCarry = {};
    this.seedTranscriptState(raw, snapshot.identity);
    return mapPiJsonlLines(raw.split('\n'), 0, true, this.turnCarry, this.rt.dialect, true, this.userEchoes()?.assigner());
  }

  getHistorySourceIdentity(): HistorySourceIdentity | undefined {
    const identity = fileHistorySourceIdentity(this.sessionPath);
    const registry = this.userEchoes();
    // As the Drive connection does: rows keyed through the registry change only when it drops a
    // correlation or is replaced, and the token names both.
    return identity && registry
      ? { ...identity, rewriteToken: `${identity.rewriteToken ?? ''}:echo${registry.token}` }
      : identity;
  }

  private startWatch(): void {
    if (this.closed) return;
    if (!this.directoryWatcher) {
      const watchedName = basename(this.sessionPath);
      try {
        // The directory watch is the replacement detector: unlike the file watch, it remains bound
        // to the directory when a new inode is renamed onto the session path.
        this.directoryWatcher = watch(dirname(this.sessionPath), (_event, filename) => {
          if (filename != null && String(filename) !== watchedName) return;
          this.scheduleTailRead(80);
        });
      } catch {
        // The file watch below can still serve ordinary append-only transcripts.
      }
    }
    this.startFileWatch();
  }

  private startFileWatch(): void {
    if (this.closed || this.watcher) return;
    try {
      this.watcher = watch(this.sessionPath, () => this.scheduleTailRead(80));
    } catch {
      return;
    }
  }

  private scheduleTailRead(delayMs: number): void {
    if (this.closed) return;
    const generation = this.watchGeneration;
    setTimeout(() => {
      if (this.closed || generation !== this.watchGeneration) return;
      this.readTail();
    }, delayMs);
  }

  private readTail(): void {
    if (this.closed) return;
    let snapshot: PiHistoryFileSnapshot;
    try {
      snapshot = readPiHistoryFileSnapshot(this.sessionPath);
    } catch {
      return;
    }
    const buf = snapshot.buffer;
    const identity = snapshot.identity;
    const prefixLength = Math.min(this.offset, HISTORY_SOURCE_REWRITE_PREFIX_BYTES);
    const observedPrefixToken = createHash('sha256')
      .update(buf.subarray(0, Math.min(prefixLength, buf.length)))
      .digest('base64url');
    const sourceReplaced = !!this.historySourceId
      && !!identity.sourceId
      && identity.sourceId !== this.historySourceId;
    const prefixRewritten = !!this.rewriteToken
      && observedPrefixToken !== this.rewriteToken;
    if (buf.length < this.offset || sourceReplaced || prefixRewritten) {
      this.resetToSnapshot(snapshot);
      return;
    }
    if (buf.length <= this.offset) return;
    const chunk = buf.subarray(this.offset).toString('utf8');
    const combined = this.tailBuffer + chunk;
    const lines = combined.split('\n');
    const nextTailBuffer = lines.pop() ?? '';
    const rows = parsePiJsonlRows(lines, this.lineIndex);

    let expectedParent = this.lastEntryId;
    const newMessageKeys = new Set<string>();
    const newClientKeys = new Set<string>();
    for (const row of rows) {
      const id = typeof row.obj?.id === 'string' && row.obj.id ? row.obj.id : undefined;
      if (id && Object.prototype.hasOwnProperty.call(row.obj, 'parentId')) {
        const parentId = row.obj.parentId == null ? undefined : String(row.obj.parentId);
        if (expectedParent && parentId !== expectedParent) {
          this.resetToSnapshot(snapshot);
          return;
        }
        expectedParent = id;
      } else if (id) {
        expectedParent = id;
      }
      const correlation = piCollabPromptCorrelation(piJsonlRowMessage(row.obj));
      if (!correlation) continue;
      const repeatedMessageKey = this.correlationMessageKeys.has(correlation.messageKey)
        || newMessageKeys.has(correlation.messageKey);
      const repeatedClientKey = !!correlation.clientKey
        && (this.correlationClientKeys.has(correlation.clientKey)
          || newClientKeys.has(correlation.clientKey));
      if (repeatedMessageKey || repeatedClientKey) {
        this.resetToSnapshot(snapshot);
        return;
      }
      newMessageKeys.add(correlation.messageKey);
      if (correlation.clientKey) newClientKeys.add(correlation.clientKey);
    }

    this.offset = buf.length;
    this.tailBuffer = nextTailBuffer;
    this.historySourceId = identity.sourceId;
    this.rewriteToken = identity.rewriteToken;
    this.lastEntryId = expectedParent;
    for (const key of newMessageKeys) this.correlationMessageKeys.add(key);
    for (const key of newClientKeys) this.correlationClientKeys.add(key);
    if (!lines.length) return;
    const assign = this.userEchoes()?.assigner(this.echoCursor, (key) => { this.echoCursor = key; });
    const messages = mapPiJsonlLines(lines, this.lineIndex, false, this.turnCarry, this.rt.dialect, false, assign);
    this.lineIndex += lines.length;
    for (const m of messages) this.emit(m);
  }

  async sendPrompt(): Promise<void> {
    throw new Error(`This ${this.rt.dialect.displayName} session is read-only in Observe mode. Tap Drive to take over before sending prompts.`);
  }

  async respondPermission(): Promise<void> {
    throw new Error(`This ${this.rt.dialect.displayName} session is read-only in Observe mode. Tap Drive to respond from ${PRODUCT_IDENTITY.productName}.`);
  }

  async answerQuestion(): Promise<void> {
    throw new Error(`This ${this.rt.dialect.displayName} session is read-only in Observe mode. Tap Drive to answer from ${PRODUCT_IDENTITY.productName}.`);
  }

  async rejectQuestion(): Promise<void> {
    throw new Error(`This ${this.rt.dialect.displayName} session is read-only in Observe mode. Tap Drive to answer from ${PRODUCT_IDENTITY.productName}.`);
  }

  async sendFile(): Promise<void> {
    throw new Error(`This ${this.rt.dialect.displayName} session is read-only in Observe mode. Tap Drive to upload files.`);
  }

  async listCommands(): Promise<SlashCommand[]> {
    return [];
  }

  async runCommand(): Promise<CommandResult | void> {
    throw new Error(`This ${this.rt.dialect.displayName} session is read-only in Observe mode. Tap Drive to run commands.`);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.watchGeneration++;
    this.watcher?.close();
    this.directoryWatcher?.close();
    this.watcher = undefined;
    this.directoryWatcher = undefined;
    this.handlers.clear();
  }
}

// ── mapping helpers ───────────────────────────────────────────────────────────

/** Commands the engine asks only to learn whether a build has them. A build without one answers
 *  `Unknown command` with no id (Pi 0.78.1 and omp 17.4.2 rpc-mode), so the refusal is matched by
 *  its command name to the request of that type still waiting, instead of waiting out a timeout. */
const PI_OPTIONAL_PROBES: ReadonlySet<string> = new Set(['get_available_thinking_levels']);

function piUnansweredProbeRefusal(obj: any, pendingTypes: ReadonlyMap<string, string>): string | undefined {
  if (obj?.type !== 'response' || obj.id || obj.success !== false || !PI_OPTIONAL_PROBES.has(obj.command)) return undefined;
  for (const [id, type] of pendingTypes) if (type === obj.command) return id;
  return undefined;
}

function piModelKey(model: { providerID: string; modelID: string }): string {
  return `${model.providerID}\u0000${model.modelID}`;
}

/** Pi lists the current model's levels on request; omp already put them in its state. */
async function piAdvertisedLevels(state: any, rpc: (cmd: Record<string, unknown>) => Promise<any>): Promise<unknown> {
  if (Array.isArray(state?.thinkingLevels)) return undefined;
  const answer = await rpc({ type: 'get_available_thinking_levels' });
  return answer?.success === true ? answer.data?.levels : undefined;
}

const PI_COLLAB_PROMPT_TYPE = 'collab-prompt';
const PI_SKILL_PROMPT_TYPE = 'skill-prompt';
const PI_REMOTE_USER_KEY_PREFIX = 'u:remote:';
const PI_RPC_COLLAB_PROMPT_COMMAND = '__cosyncing_rpc_prompt';

/** Initial OMP delivery must persist promptly. A steer issued during an active run is different:
 * native OMP queues it and may not emit its correlated message_start until an arbitrarily long
 * model/tool span reaches the next turn boundary. OMP can also publish terminal agent_end before
 * its post-settle stranded-queue drain starts that turn, so only exact correlation, explicit
 * extension failure, or connection close settles it—not a wall-clock or agent_end shortcut. */
export function ompNativePromptAckDeadlineMs(streaming: boolean): number | undefined {
  return streaming ? undefined : 15_000;
}

function boundedPiCorrelationString(value: unknown, max = 256): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text && text.length <= max ? text : undefined;
}

/** Recognize only the bridge's exact persisted app-prompt envelope. Ordinary user messages and
 *  unrelated custom messages remain unstamped; correlation is never guessed from text/order. */
function piCollabPromptCorrelation(message: any): { messageKey: string; clientKey?: string; sentAt: number } | undefined {
  if (
    message?.role !== 'custom'
    || message?.customType !== PI_COLLAB_PROMPT_TYPE
    // Pi 0.78.1 drops attribution from custom messages; exact cosyncing details remain durable.
    || (message?.attribution !== undefined && message.attribution !== 'user')
  ) return undefined;
  const details = message?.details;
  if (!details || typeof details !== 'object' || details.from !== 'cosyncing') return undefined;
  const messageKey = boundedPiCorrelationString(details.messageKey);
  if (!messageKey?.startsWith(PI_REMOTE_USER_KEY_PREFIX)) return undefined;
  const clientKey = details.clientKey == null ? undefined : boundedPiCorrelationString(details.clientKey);
  if (details.clientKey != null && !clientKey) return undefined;
  const sentAt = nativeTimeMs(details.sentAt);
  if (sentAt === undefined) return undefined;
  return { messageKey, ...(clientKey ? { clientKey } : {}), sentAt };
}

/** Recognize Pi/OMP's native expanded skill envelope without exposing the expanded instructions as
 *  the user's transcript text. The absolute resource-loader path and line count distinguish the
 *  native envelope from arbitrary display-only custom messages; explicit foreign attribution is
 *  rejected while Pi 0.78.1's known attribution omission remains readable. */
function piSkillPromptInvocation(message: any): { text: string; sentAt?: number } | undefined {
  if (
    message?.role !== 'custom'
    || message?.customType !== PI_SKILL_PROMPT_TYPE
    || message?.display !== true
    || (message?.attribution !== undefined && message.attribution !== 'user')
  ) return undefined;
  const details = message?.details;
  if (!details || typeof details !== 'object') return undefined;
  const name = boundedPiCorrelationString(details.name, 128);
  const path = boundedPiCorrelationString(details.path, 4096);
  const args = details.args == null ? undefined : boundedPiCorrelationString(details.args, 4096);
  // The bridge stamps a durable invocation clock. Native terminal /skill commands do not, so their
  // persisted custom-message timestamp remains the best available clock.
  const sentAt = nativeTimeMs(details.sentAt) ?? nativeTimeMs(message.timestamp);
  if (
    !name
    || !/^[A-Za-z0-9._:-]+$/.test(name)
    || !path
    || !isAbsolute(path)
    || (details.args != null && !args)
    || !Number.isInteger(details.lineCount)
    || details.lineCount < 0
    || details.lineCount > 1_000_000
  ) return undefined;
  return {
    text: `/skill:${name}${args ? ` ${args}` : ''}`,
    ...(sentAt !== undefined ? { sentAt } : {}),
  };
}

/** Keys one entry's rows the way the live stream keyed them, where the entry alone cannot. */
interface PiEntryKeys {
  /** The optimistic echo key a Drive connection gave this user prompt before Pi persisted it. */
  userKey?: string;
  userClientKey?: string;
  /** See {@link piAssistantKeyBase}. */
  assistantKeyBase?: string;
}

/**
 * The reload-stable identity of one assistant message, shared by its live deltas and its session
 * entry: the message's own `timestamp`. Pi's RPC stream carries no entry id (the session file mints
 * it when it persists the message), so an entry-id key could never be known live. The timestamp is
 * set once when the provider stream starts, travels on every `message_start`/`message_update`
 * partial, and is persisted unchanged on the entry, so both sides derive the same key from it.
 */
function piAssistantKeyBase(message: any): string | undefined {
  const timestamp = message?.timestamp;
  return typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0
    ? `a${timestamp}`
    : undefined;
}

/** The key base of the next assistant message carrying `base`: `base` itself the first time, then
 *  `base~1`, `base~2`, … Two messages sharing one timestamp would otherwise share every text key
 *  and merge into one row. Live and history count the session's messages in the same order, so
 *  they agree on the suffix. Never observed on a real session file, but a merge would lose text. */
function nextPiAssistantKeyBase(base: string, counts: Map<string, number>): string {
  const seen = counts.get(base) ?? 0;
  counts.set(base, seen + 1);
  return seen === 0 ? base : `${base}~${seen}`;
}

/** How many non-empty blocks of `kind` precede `index` in an assistant message: the ordinal a
 *  history read gives the block at `index` (it skips empty blocks, as {@link mapPiMessage} does). */
function piAssistantBlockOrdinal(message: any, index: number, kind: 'text' | 'thinking'): number | undefined {
  const content = message?.content;
  if (!Array.isArray(content) || !Number.isInteger(index) || index < 0 || index >= content.length) return undefined;
  let ordinal = 0;
  for (let i = 0; i < index; i += 1) {
    const block = content[i];
    if (block?.type === kind && (kind === 'text' ? block.text : block.thinking)) ordinal += 1;
  }
  return ordinal;
}

function mapPiMessage(
  m: any,
  index = 0,
  argsByCallId?: Map<string, any>,
  keyBase?: string,
  entryTimestamp?: number,
  allowCollabCorrelation = true,
  skillUserKey?: string,
  keys?: PiEntryKeys,
): AgentMessage[] {
  const out: AgentMessage[] = [];
  if (m?.role === 'user') {
    const text = contentToText(m.content);
    const imageCount = contentImageCount(m.content);
    // Key by Pi's message id when present, else deterministically by position — so the history copy
    // dedupes against any live echo and keys identically across reattaches (OpenCode keys its too).
    // A Drive connection's own prompt keeps the key its live echo already carried.
    const key = keys?.userKey ?? keyBase ?? (m.id != null ? String(m.id) : `h${index}`);
    const sentAt = nativeTimeMs(m.timestamp) ?? entryTimestamp;
    if (text || imageCount > 0) out.push({
      type: 'user-message',
      text,
      key,
      turnId: key,
      sentAt,
      ...(keys?.userKey && keys.userClientKey ? { clientKey: keys.userClientKey } : {}),
      ...(imageCount ? { imageCount } : {}),
    });
  } else if (m?.role === 'custom') {
    const correlation = piCollabPromptCorrelation(m);
    const skill = piSkillPromptInvocation(m);
    if (!correlation && !skill) return out;
    const text = skill?.text ?? contentToText(m.content);
    const imageCount = contentImageCount(m.content);
    const key = correlation
      ? (allowCollabCorrelation ? correlation.messageKey : (keyBase ?? `h${index}`))
      : (skillUserKey ?? keyBase ?? `h${index}`);
    const sentAt = correlation?.sentAt ?? skill?.sentAt ?? entryTimestamp;
    if (text || imageCount > 0) out.push({
      type: 'user-message',
      text,
      key,
      turnId: key,
      sentAt,
      ...(correlation && allowCollabCorrelation && correlation.clientKey ? { clientKey: correlation.clientKey } : {}),
      ...(imageCount ? { imageCount } : {}),
    });
  } else if (m?.role === 'assistant') {
    const content = Array.isArray(m.content) ? m.content : [];
    const base = keys?.assistantKeyBase ?? keyBase;
    let textSeq = 0;
    let thinkingSeq = 0;
    for (const c of content) {
      // A null or primitive block (a malformed entry) costs that block, never the history read.
      if (!c || typeof c !== 'object') continue;
      if (c.type === 'text' && c.text) out.push({ type: 'model-output', text: c.text, final: true, key: base ? `${base}:t:${textSeq++}` : undefined });
      else if (c.type === 'thinking' && c.thinking) out.push({ type: 'thinking', text: c.thinking, key: base ? `${base}:r:${thinkingSeq++}` : undefined });
      else if (c.type === 'toolCall') {
        const semantic = piToolSemantic(c.name ?? 'tool', { args: c.arguments, hasResult: false });
        out.push({ type: 'tool-call', callId: c.id ?? '', toolName: c.name ?? 'tool', toolClass: piToolDisplayClass(c.name ?? 'tool'), args: c.arguments, ...(semantic ? { semantic } : {}) });
      }
    }
    const u = m.usage;
    if (u) out.push({ type: 'token-count', input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, cost: u.cost?.total });
  } else if (m?.role === 'toolResult') {
    const text = contentToText(m.content);
    const callId = m.toolCallId ?? '';
    const toolName = m.toolName ?? 'tool';
    const args = argsByCallId?.get(String(callId));
    const parts = enrichPiToolResult(toolName, { text, details: m.details, isError: !!m.isError, args });
    const semantic = piToolSemantic(toolName, { args, details: m.details, text, isError: !!m.isError, hasResult: true });
    out.push({ type: 'tool-result', callId, toolName, toolClass: piToolDisplayClass(toolName), ...(semantic ? { semantic } : {}), isError: !!m.isError, result: text, ...parts });
  }
  return out;
}

export function mapPiJsonlText(
  raw: string,
  firstIndex = 0,
  dialect: PiDialect = PI_DIALECT,
  userEchoes?: PiUserEchoAssigner,
): AgentMessage[] {
  return mapPiJsonlLines(raw.split('\n'), firstIndex, true, undefined, dialect, true, userEchoes);
}

/** Sessions whose Drive prompt echoes an adapter remembers at once. */
const PI_USER_ECHO_SESSIONS = 128;

/** Answers, for each plain user entry of one history read in file order, the echo key it takes. */
export type PiUserEchoAssigner = (lineIndex: number, text: string) => { key: string; clientKey?: string } | undefined;

interface PiUserEchoCorrelation {
  key: string;
  /** The prompt text as sent, which Pi persists unchanged unless it expands or transforms it. */
  text: string;
  clientKey?: string;
  /** Lines the session file held when the prompt was sent: its entry can only come after them. */
  fenceLine: number;
  /** The prompt can no longer produce an entry (refused, skipped by a later prompt's message, or
   *  its connection closed first), so no entry may take its key. */
  retired: boolean;
}

/**
 * The durable key of upstream Pi's own Drive prompts.
 *
 * Upstream Pi persists a plain prompt with an entry id it mints itself, after the prompt was sent,
 * and nothing the broker sent survives into that entry (unlike OMP's correlated prompt command). The
 * live echo therefore has to carry a key before any durable identity exists, and history must give
 * the entry that same key or a client merging by key shows the prompt twice.
 *
 * This records each sent prompt with its text and the line count the file had when it was sent. A
 * history read then hands the echo keys, in send order, to the plain user entries written after
 * each fence — the order in which the live stream consumes them (one per user `message_start`,
 * oldest first). Pi starts prompts in send order, so an entry carrying a later prompt's exact text
 * skips the ones before it: those never produced an entry (Pi 0.78.1 runs an extension command, or
 * an input handler that handles the text, without persisting a message). An entry whose text
 * matches none (a skill or prompt template Pi expanded) takes the oldest. A prompt that can no
 * longer be delivered is retired so no later entry takes its key.
 *
 * Adding a correlation never changes a row already in history: its entry is written after the
 * fence. Only dropping one does (the bound, or a rewritten file), and that advances
 * {@link token}, which the connection folds into its history source identity so caches and
 * cursors from before it are refused rather than silently re-keyed.
 */
export class PiUserEchoRegistry {
  static readonly MAX_CORRELATIONS = 256;
  private static instances = 0;
  /** Distinguishes this registry from one that replaced it after the adapter dropped it. */
  private readonly epoch = ++PiUserEchoRegistry.instances;
  private readonly correlations: PiUserEchoCorrelation[] = [];
  /** The file the fences count lines of: its inode, and its prefix hash once the prefix is whole. */
  private sourceId: string | undefined;
  private prefixToken: string | undefined;
  private dropped = 0;

  /** Changes whenever the keys this registry gives history rows could have changed: a correlation
   *  was dropped, or this is a different registry. Adding one never changes an existing row. */
  get token(): string {
    return `${this.epoch}.${this.dropped}`;
  }

  add(
    key: string,
    fenceLine: number,
    text: string,
    clientKey: string | undefined,
    identity: HistorySourceIdentity | undefined,
  ): void {
    this.bind(identity);
    this.correlations.push({ key, text, fenceLine, retired: false, ...(clientKey ? { clientKey } : {}) });
    while (this.correlations.length > PiUserEchoRegistry.MAX_CORRELATIONS) {
      this.correlations.shift();
      this.dropped += 1;
    }
  }

  retire(key: string): void {
    for (const correlation of this.correlations) {
      if (correlation.key === key) correlation.retired = true;
    }
  }

  /** A replaced or rewritten file renumbers its lines, so every fence is void: drop them all. The
   *  prefix hash covers a fixed-size prefix, so it only proves a rewrite once the file is at least
   *  that long; below it, the hash moves with every append. */
  bind(identity: HistorySourceIdentity | undefined): void {
    if (!identity) return;
    const prefixToken = (identity.appendPosition ?? 0) >= HISTORY_SOURCE_REWRITE_PREFIX_BYTES
      ? identity.rewriteToken
      : undefined;
    const replaced = this.sourceId !== undefined && this.sourceId !== identity.sourceId;
    const rewritten = this.prefixToken !== undefined && prefixToken !== undefined && this.prefixToken !== prefixToken;
    if ((replaced || rewritten) && this.correlations.length > 0) {
      this.dropped += this.correlations.length;
      this.correlations.length = 0;
    }
    if (replaced || rewritten) this.prefixToken = undefined;
    this.sourceId = identity.sourceId;
    this.prefixToken ??= prefixToken;
  }

  /**
   * `after` continues an earlier read of the same file: an Observe tail maps each appended window
   * on its own, and the correlations up to the one its previous window gave an entry (`after`) are
   * spent, taken or skipped. `onTake` reports each key handed out, so the caller can continue.
   */
  assigner(after?: string, onTake?: (key: string) => void): PiUserEchoAssigner | undefined {
    const from = after === undefined ? 0 : this.correlations.findIndex((correlation) => correlation.key === after) + 1;
    const live = this.correlations.slice(from).filter((correlation) => !correlation.retired);
    if (live.length === 0) return undefined;
    let next = 0;
    return (lineIndex, text) => {
      const matched = live.findIndex((correlation, index) =>
        index >= next && correlation.fenceLine <= lineIndex && correlation.text === text);
      const taken = matched >= 0 ? matched : next;
      const head = live[taken];
      if (!head || lineIndex < head.fenceLine) return undefined;
      next = taken + 1;
      onTake?.(head.key);
      return { key: head.key, ...(head.clientKey ? { clientKey: head.clientKey } : {}) };
    };
  }
}

interface ParsedPiJsonlRow {
  obj: any;
  index: number;
}

function piJsonlRowMessage(obj: any): any | undefined {
  if (obj?.type === 'message') return obj.message;
  if (obj?.type === 'custom' && obj.customType === 'cosyncing-run-end') return { ...obj.data, role: 'cosyncingRunEnd' };
  if (obj?.type !== 'custom_message') return undefined;
  return {
    role: 'custom',
    customType: obj.customType,
    content: obj.content,
    display: obj.display,
    details: obj.details,
    attribution: obj.attribution,
    timestamp: obj.timestamp,
  };
}

function parsePiJsonlRows(lines: string[], firstIndex = 0): ParsedPiJsonlRow[] {
  const rows: ParsedPiJsonlRow[] = [];
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    try {
      rows.push({ obj: JSON.parse(line), index: firstIndex + i });
    } catch {
      /* a torn/malformed line is not a native entry */
    }
  });
  return rows;
}

/**
 * The leaf a reload of the file selects, by omp's replay rule (`resolveSessionLeafId`,
 * `session-entries.ts`, omp 19.1.0): an entry written off the active branch (late model usage, a
 * result routed back to the branch it started on) records the leaf it interrupted as
 * `activeLeafId`, and replaying it selects that leaf, not the entry. `null` records a cleared leaf.
 * A captured leaf that no longer exists falls back to the newest entry that selects itself. Pi
 * never writes the field, so for Pi this is the last entry, as before.
 */
function piReplayedLeaf(identified: ParsedPiJsonlRow[], byId: Map<string, ParsedPiJsonlRow>): ParsedPiJsonlRow | undefined {
  const last = identified[identified.length - 1];
  if (!last || !Object.prototype.hasOwnProperty.call(last.obj, 'activeLeafId')) return last;
  const captured = last.obj.activeLeafId;
  if (captured === null) return undefined;
  if (typeof captured === 'string' && byId.has(captured)) return byId.get(captured);
  for (let index = identified.length - 1; index >= 0; index -= 1) {
    const row = identified[index]!;
    if (!Object.prototype.hasOwnProperty.call(row.obj, 'activeLeafId') || row.obj.activeLeafId === row.obj.id) return row;
  }
  return undefined;
}

/** Reconstruct SessionManager.getBranch() from an on-disk append-only tree. Current Pi/OMP rows
 *  carry id/parentId; the leaf a reload replays ({@link piReplayedLeaf}) is the durable leaf.
 *  Legacy linear fixtures without parentId fall back to their complete row order. Duplicate ids
 *  are structurally ambiguous and likewise fall back, where correlation uniqueness still fails
 *  closed. */
function activePiJsonlRows(rows: ParsedPiJsonlRow[]): ParsedPiJsonlRow[] {
  // The session header carries the session's id and no parentId, but it is not a tree entry (Pi's
  // own index skips it too): counted as one, every real file looked parentless and kept every
  // branch, abandoned ones included.
  const isTreeEntry = (row: ParsedPiJsonlRow): boolean =>
    typeof row.obj?.id === 'string' && !!row.obj.id && row.obj.type !== 'session';
  const identified = rows.filter(isTreeEntry);
  if (!identified.length || !identified.every((row) => Object.prototype.hasOwnProperty.call(row.obj, 'parentId'))) {
    return rows;
  }
  const byId = new Map<string, ParsedPiJsonlRow>();
  for (const row of identified) {
    const id = String(row.obj.id);
    if (byId.has(id)) return rows;
    byId.set(id, row);
  }
  const activeIds = new Set<string>();
  let cursor: ParsedPiJsonlRow | undefined = piReplayedLeaf(identified, byId);
  while (cursor) {
    const id = String(cursor.obj.id);
    if (activeIds.has(id)) break; // cycle: retain only the bounded leaf walk
    activeIds.add(id);
    const parentId = cursor.obj.parentId;
    if (parentId == null) break;
    cursor = byId.get(String(parentId));
  }
  return rows.filter((row) => !isTreeEntry(row) || activeIds.has(String(row.obj.id)));
}

/**
 * The turn a mapped window left OPEN, carried into the next window.
 *
 * The observe tail maps the session file in arbitrary append chunks. A turn's
 * evidence routinely spans chunks — the prompt arrives in one read, the final
 * assistant entry in a later one — and a stateless mapper could then never
 * compute the same run summary a whole-file read does. The connection threads
 * this accumulator through consecutive windows, so a turn closed by a later
 * chunk carries the exact start evidence its opening chunk recorded, and the
 * live view converges with a reload instead of trailing it.
 */
export interface PiJsonlTurnCarry {
  open?: PiOpenTurn;
  /** User-turn ordinal for the next prompt in a later append window. This makes an incremental
   *  observe tail mint the same summary identity as a fresh whole-file reload. */
  nextUserOrdinal?: number;
  /** Assistant messages per key base so far (see {@link nextPiAssistantKeyBase}), so a later window
   *  resolves a repeated timestamp exactly as a whole-file read does. */
  assistantKeyBaseCounts?: Map<string, number>;
  /** Arguments of the tool calls read so far whose result has not been read yet, by call id: a
   *  result in a later window is built from them exactly as a whole-file read builds it. */
  toolArgs?: Map<string, any>;
  /** Usage written while no turn was open, held for the next turn. */
  heldTokens?: PiOpenTurn['tokens'];
}

/** Tool calls a tail keeps waiting for their result; the oldest are forgotten beyond this. */
const PI_PENDING_TOOL_ARGS_MAX = 256;

type PiOpenTurn = {
  nativeEnd?: { completedAt: number; status: 'done' | 'error' | 'cancelled' };
  /** Reload-stable summary identity. Pi's live user events expose no JSONL entry id, so all three
   *  paths use the user's durable transcript ordinal instead (`u0`, `u1`, ...). */
  summaryAnchor?: string;
  /** Opening durable user entry key — links the summary to the reloaded user bubble. */
  userKey?: string;
  /** The opening prompt's own timestamp: the turn's authoritative start. */
  startedAt?: number;
  /** Newest assistant entry seen for the turn, with its completion evidence. */
  lastAssistant?: {
    keyBase: string;
    stopReason?: string;
    errored: boolean;
    /** Entry write time — present only when the source records it (JSONL). */
    completedAt?: number;
    textKey?: string;
  };
  tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number };
};

function mapPiJsonlLines(
  lines: string[],
  firstIndex = 0,
  includeTotals = false,
  carry?: PiJsonlTurnCarry,
  dialect: PiDialect = PI_DIALECT,
  activeBranchOnly = false,
  userEchoes?: PiUserEchoAssigner,
): AgentMessage[] {
  const entries: PiMappedEntry[] = [];
  const parsedRows = parsePiJsonlRows(lines, firstIndex);
  const active = activeBranchOnly ? new Set(activePiJsonlRows(parsedRows)) : undefined;
  for (const row of parsedRows) {
    const { obj, index } = row;
    // Usage the runtime spent outside a message (Pi's cache warms, omp's model usage) counts toward
    // the turn totals wherever it sits in the tree, an abandoned branch included, and is never a row.
    const usage = piUsageEntryUsage(obj);
    if (usage) {
      entries.push({ message: undefined, usage, index, keyBase: `h${index}` });
      continue;
    }
    if (active && !active.has(row)) continue;
    const message = piJsonlRowMessage(obj);
    if (!message) continue;
    const keyBase = obj.id != null ? String(obj.id) : message.id != null ? String(message.id) : `h${index}`;
    entries.push({
      message,
      index,
      keyBase,
      entryAt: nativeTimeMs(obj.timestamp),
      messageAt: nativeTimeMs(message.timestamp),
    });
  }
  const argsByCallId = new Map<string, any>(carry?.toolArgs);
  for (const e of entries) {
    const m = e.message;
    if (m?.role === 'assistant' && Array.isArray(m.content)) {
      for (const c of m.content) if (c?.type === 'toolCall' && c.id != null) argsByCallId.set(String(c.id), c.arguments);
    }
  }
  const mapped = mapPiMessages(entries, argsByCallId, includeTotals, carry, dialect, userEchoes);
  if (carry) {
    const pending = new Map(argsByCallId);
    for (const e of entries) {
      if (e.message?.role === 'toolResult' && e.message.toolCallId != null) pending.delete(String(e.message.toolCallId));
    }
    for (const callId of pending.keys()) {
      if (pending.size <= PI_PENDING_TOOL_ARGS_MAX) break;
      pending.delete(callId);
    }
    carry.toolArgs = pending;
  }
  return mapped;
}

/** Pi's terminal stop reasons. `toolUse` means the run continues; absence proves nothing. */
function piTerminalStopReason(stopReason: unknown): 'done' | 'cancelled' | 'error' | undefined {
  if (stopReason === 'stop') return 'done';
  if (stopReason === 'aborted') return 'cancelled';
  if (stopReason === 'error') return 'error';
  return undefined;
}

function piAssistantRetryIsSuperseded(message: any): boolean {
  const recovery = message?.retryRecovery;
  return recovery?.kind === 'auto-retry'
    && (recovery.status === 'superseded' || recovery.status === 'recovered');
}

function accumulatePiUsage(
  into: { tokens?: PiOpenTurn['tokens'] },
  usage: any,
): void {
  const tokens = piUsageTokens(usage);
  if (!tokens) return;
  const sum = into.tokens ?? {};
  for (const field of ['input', 'output', 'cacheRead', 'cacheWrite', 'cost'] as const) {
    const value = tokens[field];
    if (typeof value === 'number' && Number.isFinite(value)) {
      sum[field] = (sum[field] ?? 0) + value;
    }
  }
  into.tokens = sum;
}

/**
 * One run summary per USER TURN, from evidence only.
 *
 * The retired per-assistant-entry summaries fabricated both halves of the
 * footer: every entry present in a snapshot was stamped `done` — a reload
 * mid-turn showed a completed "Ran for …" for a run still going — and its
 * duration was inferred from the ADJACENT user message's timestamp against the
 * entry's own, which measures neither the run nor the message (an assistant
 * entry's embedded timestamp is its request-creation time and routinely EQUALS
 * the preceding entry's). The rules here:
 *
 *  - `startedAt` is the opening prompt entry's own timestamp — the durable
 *    record of the same instant the live `turn_start`/`agent_start` events
 *    stamp, so live and reload agree.
 *  - `completedAt` is the final assistant ENTRY's write time. Only the JSONL
 *    entry envelope records it; a source without it (RPC `get_messages`)
 *    yields a summary with no completion clock and no duration, never an
 *    inferred one.
 *  - A turn is CLOSED only with evidence: a terminal stopReason
 *    (`stop`/`aborted`/`error`), or a later user entry proving the run ended.
 *    Anything else — a trailing `toolUse`, a bare prompt, a window that ends
 *    mid-run — stays `running`, which the client renders without a footer.
 *  - Missing or contradictory clocks omit the duration rather than guess.
 */
function mapPiMessages(
  entries: PiMappedEntry[],
  argsByCallId: Map<string, any>,
  includeTotals: boolean,
  carry?: PiJsonlTurnCarry,
  dialect: PiDialect = PI_DIALECT,
  userEchoes?: PiUserEchoAssigner,
): AgentMessage[] {
  const out: AgentMessage[] = [];
  const summaries: AgentMessage[] = [];
  let open: PiOpenTurn | undefined = carry?.open;
  let nextUserOrdinal = carry?.nextUserOrdinal ?? 0;
  const assistantKeyBaseCounts = carry ? (carry.assistantKeyBaseCounts ??= new Map()) : new Map<string, number>();
  const assistantKeyBaseFor = (message: any): string | undefined => {
    const base = piAssistantKeyBase(message);
    return base ? nextPiAssistantKeyBase(base, assistantKeyBaseCounts) : undefined;
  };
  const correlationCounts = new Map<string, number>();
  const clientKeyCounts = new Map<string, number>();
  for (const e of entries) {
    const correlation = piCollabPromptCorrelation(e.message);
    if (!correlation) continue;
    correlationCounts.set(correlation.messageKey, (correlationCounts.get(correlation.messageKey) ?? 0) + 1);
    if (correlation.clientKey) clientKeyCounts.set(correlation.clientKey, (clientKeyCounts.get(correlation.clientKey) ?? 0) + 1);
  }
  const correlationIsUnique = (correlation: { messageKey: string; clientKey?: string }): boolean =>
    correlationCounts.get(correlation.messageKey) === 1
    && (!correlation.clientKey || clientKeyCounts.get(correlation.clientKey) === 1);

  const summarize = (turn: PiOpenTurn, closed: boolean): AgentMessage | undefined => {
    const last = turn.lastAssistant;
    if (!turn.userKey && !last) return undefined;
    // A prompt the agent never answered before the next one carries no run
    // evidence at all — summarizing it as completed would mint one hollow
    // "done" footer per prompt. Only the trailing OPEN turn may stand on the
    // prompt alone (as `running`, which renders no footer).
    if (closed && !last) return undefined;
    const anchor = turn.summaryAnchor ?? turn.userKey ?? last!.keyBase;
    const terminal = last ? piTerminalStopReason(last.stopReason) : undefined;
    const status = !closed
      ? 'running'
      : last?.errored
        ? 'error'
        : (turn.nativeEnd?.status ?? terminal ?? 'done');
    const startedAt = turn.startedAt;
    const completedAt = closed ? turn.nativeEnd?.completedAt ?? last?.completedAt : undefined;
    const totalRuntimeMs = closed
      && startedAt != null
      && completedAt != null
      && completedAt >= startedAt
      ? completedAt - startedAt
      : undefined;
    return {
      type: 'run-summary',
      key: `${dialect.eventKeyNamespace}${anchor}`,
      turnId: anchor,
      userMessageKey: turn.userKey,
      assistantMessageKey: last?.textKey,
      status,
      ...(startedAt != null ? { startedAt } : {}),
      ...(completedAt != null ? { completedAt } : {}),
      ...(totalRuntimeMs != null ? { totalRuntimeMs } : {}),
      ...(turn.tokens ? { tokens: turn.tokens } : {}),
      source: dialect.eventSources.jsonl,
    };
  };

  const close = (turn: PiOpenTurn | undefined, closed: boolean): void => {
    if (!turn) return;
    const summary = summarize(turn, closed);
    if (!summary) return;
    out.push(summary);
    summaries.push(summary);
  };

  // Usage outside a message counts toward the turn open where it was written, and usage written
  // between turns (an idle cache warm, omp's judge before the prompt it judges) toward the next
  // turn: the live paths can then add it as it comes, and no finished summary changes afterwards.
  let held = carry?.heldTokens;
  const countUsage = (usage: any): void => {
    if (open) return accumulatePiUsage(open, usage);
    const into: { tokens?: PiOpenTurn['tokens'] } = { tokens: held };
    accumulatePiUsage(into, usage);
    held = into.tokens;
  };
  const opened = (turn: PiOpenTurn): PiOpenTurn => {
    if (held) {
      turn.tokens = held;
      held = undefined;
    }
    return turn;
  };

  for (const e of entries) {
    if (e.usage) {
      countUsage(e.usage);
      continue;
    }
    if (e.message?.role === 'cosyncingRunEnd') {
      const end = e.message;
      const anchor = open?.summaryAnchor;
      if (anchor && end.key === `${dialect.eventKeyNamespace}${anchor}` && end.userMessageKey === anchor
        && Number.isFinite(end.completedAt) && end.completedAt >= (open?.startedAt ?? 0)
        && ['done', 'error', 'cancelled'].includes(end.status)) {
        open!.nativeEnd = end;
        close(open, true);
        open = undefined;
      }
      continue;
    }
    const correlation = piCollabPromptCorrelation(e.message);
    const skill = piSkillPromptInvocation(e.message);
    const allowCorrelation = !correlation || correlationIsUnique(correlation);
    const isUserBoundary = e.message?.role === 'user' || !!correlation || !!skill;
    const ordinalAnchor = isUserBoundary ? `u${nextUserOrdinal++}` : undefined;
    // Only a plain user entry can be a Drive connection's uncorrelated prompt, and the live stream
    // consumes one echo per such entry, so the assigner is asked exactly once for each of them.
    const echo = e.message?.role === 'user' && !correlation && !skill
      ? userEchoes?.(e.index, contentToText(e.message.content))
      : undefined;
    const assistantKeyBase = e.message?.role === 'assistant' ? assistantKeyBaseFor(e.message) : undefined;
    const rows = mapPiMessage(
      e.message,
      e.index,
      argsByCallId,
      e.keyBase,
      e.entryAt ?? e.messageAt,
      allowCorrelation,
      skill ? ordinalAnchor : undefined,
      {
        ...(echo ? { userKey: echo.key, ...(echo.clientKey ? { userClientKey: echo.clientKey } : {}) } : {}),
        ...(assistantKeyBase ? { assistantKeyBase } : {}),
      },
    );
    out.push(...rows);
    if (isUserBoundary) {
      // A later prompt proves the previous run ended even without a terminal
      // stopReason (an abort can leave none behind).
      close(open, true);
      // A prompt with no text and no image renders no row: its turn still opens (the agent answers
      // it), but its summary names no user row.
      const userKey = !rows.some((row) => row.type === 'user-message')
        ? undefined
        : correlation && allowCorrelation
          ? correlation.messageKey
          : (skill ? ordinalAnchor! : echo?.key ?? e.keyBase);
      open = opened({
        summaryAnchor: correlation
          ? (allowCorrelation ? correlation.messageKey : e.keyBase)
          : ordinalAnchor!,
        userKey,
        startedAt: correlation?.sentAt ?? skill?.sentAt ?? e.messageAt ?? e.entryAt,
      });
    } else if (e.message?.role === 'assistant') {
      open ??= opened({});
      const supersededRetry = piAssistantRetryIsSuperseded(e.message);
      if (!supersededRetry) {
        open.lastAssistant = {
          keyBase: e.keyBase,
          stopReason: typeof e.message.stopReason === 'string' ? e.message.stopReason : undefined,
          errored: !!e.message.error,
          completedAt: e.entryAt,
          textKey: firstPiAssistantTextKey(e.message, assistantKeyBase ?? e.keyBase),
        };
      }
      accumulatePiUsage(open, e.message.usage);
      // Terminal evidence closes the turn immediately; the next user entry
      // opens its own.
      const terminal = !supersededRetry && open.lastAssistant !== undefined
        && (piTerminalStopReason(open.lastAssistant.stopReason) !== undefined
          || open.lastAssistant.errored);
      if (terminal) {
        close(open, true);
        open = undefined;
      }
    }
  }
  if (carry) {
    // The window ended mid-turn: hand the open evidence to the next window and
    // report the turn as running, so nothing fabricates a completion.
    carry.open = open;
    carry.nextUserOrdinal = nextUserOrdinal;
    carry.heldTokens = held;
    close(open, false);
  } else {
    close(open, false);
  }
  const totals = includeTotals ? runtimeTotalsFromRunSummaries(summaries, dialect.toolId) : undefined;
  if (totals) out.push(totals);
  return out;
}

function countJsonlLines(raw: string): number {
  if (!raw) return 0;
  const parts = raw.split('\n');
  return raw.endsWith('\n') ? parts.length - 1 : parts.length;
}

/** Count durable Pi user entries without trusting line count: session/model/tool rows share the
 *  file, while summary identity advances only for user turns. */
function countPiJsonlUserMessages(raw: string): number {
  let count = 0;
  const rows = activePiJsonlRows(parsePiJsonlRows(raw.split('\n')));
  for (const row of rows) {
    const message = piJsonlRowMessage(row.obj);
    if (message?.role === 'user' || piCollabPromptCorrelation(message) || piSkillPromptInvocation(message)) count += 1;
  }
  return count;
}

function nativeTimeMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function firstPiAssistantTextKey(message: any, keyBase: string): string | undefined {
  if (!Array.isArray(message?.content)) return undefined;
  // `mapPiMessage` numbers only non-empty blocks, so the first non-empty one is always ordinal 0.
  // Counting the empty blocks before it named a row that does not exist.
  if (message.content.some((c: any) => c?.type === 'text' && c.text)) return `${keyBase}:t:0`;
  if (message.content.some((c: any) => c?.type === 'thinking' && c.thinking)) return `${keyBase}:r:0`;
  return undefined;
}

/** Usage written after the session's last turn boundary, which a reload counts toward the next turn. */
function piTrailingUsage(rows: ParsedPiJsonlRow[]): PiOpenTurn['tokens'] {
  const into: { tokens?: PiOpenTurn['tokens'] } = {};
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const obj = rows[index]!.obj;
    const usage = piUsageEntryUsage(obj);
    if (usage) {
      accumulatePiUsage(into, usage);
      continue;
    }
    const message = piJsonlRowMessage(obj);
    if (message?.role === 'user' || message?.role === 'assistant'
      || piCollabPromptCorrelation(message) || piSkillPromptInvocation(message)) break;
  }
  return into.tokens;
}

/** One mapped session entry: a message, or usage the runtime spent outside a message. */
type PiMappedEntry = { message: any; index: number; keyBase: string; entryAt?: number; messageAt?: number; usage?: any };

/** The usage of an entry that records spend outside any message: Pi's `usage` entries (cache
 *  warms, captured Pi 1.6.0) and omp's `model_usage` (titles, the auto-thinking judge, cache warms
 *  and discarded turns; captured omp 19.1.0). Both runtimes count them in their own totals. */
function piUsageEntryUsage(obj: any): any | undefined {
  if (obj?.type !== 'usage' && obj?.type !== 'model_usage') return undefined;
  return obj.usage && typeof obj.usage === 'object' ? obj.usage : undefined;
}

function piUsageTokens(usage: any): { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number } | undefined {
  if (!usage) return undefined;
  const out = {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    cost: usage.cost?.total,
  };
  return Object.values(out).some((v) => v != null) ? out : undefined;
}

function mapPiSessionStats(stats: any): AgentMessage[] {
  if (!stats || typeof stats !== 'object') return [];
  const out: AgentMessage[] = [{ type: 'metadata-update', key: 'sessionStats', value: stats }];
  const contextUsage = piContextUsageMessage(stats.contextUsage);
  if (contextUsage) out.push(contextUsage);
  return out;
}

/** Map Pi's exact native context-usage snapshot. Session totals are deliberately not accepted here:
 *  they are cumulative and replay on every stats read, while canonical token-count frames are
 *  deltas emitted from assistant messages. */
export function piContextUsageMessage(value: unknown): AgentMessage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { tokens, contextWindow } = value as { tokens?: unknown; contextWindow?: unknown };
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) return undefined;
  if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
  return { type: 'metadata-update', key: 'contextUsage', value: { used: tokens, max: contextWindow } };
}

function runtimeTotalsFromRunSummaries(summaries: AgentMessage[], source: string): AgentMessage | undefined {
  let totalRuntimeMs = 0;
  let turnCount = 0;
  let updatedAt: number | undefined;
  for (const m of summaries) {
    if (m.type !== 'run-summary' || (m.status !== 'done' && m.status !== 'error' && m.status !== 'cancelled')) continue;
    if (typeof m.totalRuntimeMs === 'number' && m.totalRuntimeMs >= 0) {
      totalRuntimeMs += m.totalRuntimeMs;
      turnCount++;
    }
    if (typeof m.completedAt === 'number') updatedAt = updatedAt == null ? m.completedAt : Math.max(updatedAt, m.completedAt);
  }
  if (!turnCount) return undefined;
  return { type: 'metadata-update', key: 'runtimeTotals', value: { totalRuntimeMs, turnCount, updatedAt, source } };
}

function piControlState(dialect: PiDialect, opts: {
  canDrive: boolean;
  driveState: 'observing' | 'driving';
  terminalSyncActive: boolean;
  terminalSyncCommand: string;
  /** D22: the bridge extension is installed on disk, so resuming this session in the terminal WILL
   *  auto-connect the bridge → sync. Only then do we advertise `syncAvailable` on a not-yet-bridged
   *  disk row; without it, sync is not something the in-app flow can deliver (→ Take over / Observe). */
  extensionInstalled: boolean;
  /** A persisted child remains owned by the parent agent run. It is roster-visible, never a second writer. */
  agentOwned?: boolean;
  /** False leaves the readable session visible but disables every native writer and bridge handoff. */
  mutableRuntimeReady?: boolean;
  runtimeUnavailableReason?: string;
}): SessionControlState {
  const agentOwnedReason = `${dialect.displayName} subagent sessions are owned by their parent and can only be observed.`;
  const runtimeUnavailableReason = opts.runtimeUnavailableReason
    ?? `${dialect.displayName} mutable runtime is not ready.`;
  const drive = opts.mutableRuntimeReady === false
    ? { supported: false, state: 'unavailable' as const, reason: runtimeUnavailableReason }
    : opts.agentOwned
    ? { supported: false, state: 'unavailable' as const, reason: agentOwnedReason }
    : opts.driveState === 'driving'
    ? { supported: true, state: 'driving' as const }
    : opts.canDrive
      ? { supported: true, state: 'observing' as const }
      : { supported: false, state: 'unavailable' as const, reason: `${dialect.displayName} CLI is not available on PATH, so ${PRODUCT_IDENTITY.productName} cannot Drive this session.` };
  const terminalSync = opts.mutableRuntimeReady === false
    ? { supported: false, syncAvailable: false, active: false, reason: runtimeUnavailableReason }
    : opts.agentOwned
    ? { supported: false, syncAvailable: false, active: false, reason: agentOwnedReason }
    : opts.terminalSyncActive
    ? {
        supported: true,
        syncAvailable: true,
        active: true,
        presence: 'shared' as const,
        label: `Synced with ${dialect.displayName} terminal`,
        note: `This ${dialect.displayName} session is connected through the ${PRODUCT_IDENTITY.productName} bridge extension.`,
      }
    : {
        supported: true,
        // D22: only promise sync when the bridge extension is actually installed (otherwise resuming
        // won't connect a bridge and we'd be advertising sync we can't deliver).
        syncAvailable: opts.extensionInstalled,
        active: false,
        label: `Resume in ${dialect.displayName} terminal`,
        command: opts.terminalSyncCommand,
        note: `Resume this session in the ${dialect.displayName} CLI; once the installed bridge connects, the app will show it as synced.`,
      };
  return { drive, terminalSync };
}

/** D22 probe: is the cosyncing bridge extension installed where a live CLI will load it?
 *  Installed at the dialect's bridge install path (`<agentDir>/extensions/cosyncing-bridge/index.ts`). */
function piBridgeExtensionInstalled(rt: PiDialectRuntime): boolean {
  return existsSync(rt.bridgeInstallPath);
}

// True-sync on by default (issues-part2): install the embedded bridge extension when the target is absent.
// Exact current content is idempotent. Exact known legacy or unrelated content is preserved until the
// transactional setup flow obtains confirmation; marker-only evidence never authorizes an overwrite.
// Runs once per adapter instance (see PiEngineAdapter.bridgeEnsured); the dialect's autoinstall env
// override opts out. A file this call created is reported to `onInstalled` so the broker can receipt it.
function ensurePiBridgeExtension(
  rt: PiDialectRuntime,
  readiness: PiEngineReadiness,
  onInstalled?: PiAdapterOptions['onBridgeInstalled'],
): void {
  if (!readiness.ready) return;
  if (/^(0|false|no|off)$/i.test((process.env[rt.dialect.bridgeAutoinstallEnvOverride] ?? '').trim())) return;
  let created: string | undefined;
  try {
    const inspection = inspectDialectBridgeAsset(rt);
    if (inspection.status !== 'missing') return;
    const dstDir = dirname(inspection.path);
    mkdirSync(dstDir, { recursive: true });
    // `wx`: a file that appeared since the inspection is someone else's and is left alone.
    writeFileSync(inspection.path, rt.bridgeAsset.source, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    created = inspection.path;
  } catch {
    /* best-effort — doctor/setup owns the visible remediation path */
  }
  if (created === undefined || !onInstalled) return;
  try {
    onInstalled({ path: created, sha256: rt.bridgeAsset.sha256 });
  } catch {
    /* an unrecorded bridge is still current; setup adopts it on its next run */
  }
}

function piTerminalSyncCommand(
  rt: PiDialectRuntime,
  readyBin: string | null,
  file: string,
  brokerUrl: string,
  bridgeUsesIntegrationFile = false,
): string {
  // Use the exact executable qualified by readiness. A dialect-specific override must not produce
  // a handoff command that falls back to a different, unverified binary on the user's shell PATH.
  const executable = readyBin ?? rt.dialect.bin;
  const resume = `${shellQuote(executable)} --session ${shellQuote(canonicalSessionFile(file))}`;
  return bridgeUsesIntegrationFile || isDefaultBrokerUrl(brokerUrl)
    ? resume
    : `COSYNCING_BROKER=${shellQuote(brokerUrl)} ${resume}`;
}

function isDefaultBrokerUrl(brokerUrl: string): boolean {
  try {
    const u = new URL(brokerUrl);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    return u.protocol === 'http:' && port === '7734' && (host === '127.0.0.1' || host === 'localhost' || host === '::1');
  } catch {
    return brokerUrl === 'http://127.0.0.1:7734';
  }
}

/** The canonical tool-result rich-detail fields derived from a Pi result (see {@link enrichPiToolResult}). */
export interface PiToolResultParts {
  path?: string;
  diff?: string;
  fileChanges?: FileChange[];
  additions?: number;
  deletions?: number;
  exitCode?: number;
  truncated?: boolean;
  title?: string;
  durationMs?: number;
}

/**
 * Map a Pi tool result's rich details into the canonical `tool-result` fields so a phone shows the
 * SAME diffstat / exit-code / truncation chips for Pi that it already does for OpenCode — instead of
 * an opaque text blob (the audit's shared-surface tool-result-mapping gap). Shared by BOTH Pi paths:
 * the resume adapter (live `tool_execution_end` + history) and the live bridge
 * (adapter-pi/src/bridge.ts), so neither drops detail. Pi's edit tool returns `details.diff`/`.patch`;
 * bash returns `details.truncation`/`.fullOutputPath` and embeds the exit code in the error text
 * ("Command exited with code N"); the file path comes from the originating tool-call args.
 */
export function enrichPiToolResult(
  toolName: string,
  opts: { text?: string; details?: any; isError?: boolean; args?: any },
): PiToolResultParts {
  const out: PiToolResultParts = {};
  const d = opts.details ?? {};
  const args = opts.args ?? {};
  const diff = typeof d.diff === 'string' ? d.diff : typeof d.patch === 'string' ? d.patch : undefined;
  if (diff) {
    out.diff = diff;
    const { additions, deletions } = summarizeDiff(diff);
    out.additions = additions;
    out.deletions = deletions;
  }
  // A diff implies a real file op, so its path is always trustworthy. Otherwise only trust an arg
  // `path` for file read/write tools — grep/ls/find overload `path` to mean a SEARCH directory, which
  // must NOT become a path chip or a filename-style title.
  const isFileTool = /edit|write|read|create|patch|apply|multiedit|replace/i.test(toolName);
  const argPath = args.path ?? args.file_path ?? args.filePath ?? args.filename ?? d.path;
  const path = diff
    ? (typeof argPath === 'string' && argPath ? argPath : pathFromDiff(diff))
    : (isFileTool && typeof argPath === 'string' && argPath ? argPath : undefined);
  if (path) out.path = path;
  // Canonical per-file change set from the same event-time diff (single file for Pi's edit tool).
  if (diff) {
    const changes = splitUnifiedDiffFiles(diff);
    if (changes.length) out.fileChanges = changes.map((c) => (c.path ? c : { ...c, path: out.path ?? '' }));
    else if (out.path) out.fileChanges = [{ path: out.path, operation: 'edit', diff, additions: out.additions, deletions: out.deletions }];
  }
  if (d.truncation?.truncated === true || d.truncated === true) out.truncated = true;
  if (typeof d.exitCode === 'number') out.exitCode = d.exitCode;
  else if (opts.isError && opts.text) {
    // Pi appends the authoritative "Command exited with code N" status LAST (after the command's own
    // output), so take the LAST match — a command whose output itself mentions an exit code won't fool it.
    const matches = [...opts.text.matchAll(/exit(?:ed)?(?: with)? code (\d+)/gi)];
    const last = matches[matches.length - 1];
    if (last?.[1]) out.exitCode = Number(last[1]);
  }
  if (out.path) {
    const base = out.path.split(/[\\/]/).pop() || out.path;
    out.title = /edit|write|patch|apply|create|multiedit|replace/i.test(toolName) ? `Edited ${base}` : base;
  }
  const explicitDuration = Number(d.durationMs ?? d.duration_ms ?? d.elapsedMs ?? d.elapsed_ms);
  if (Number.isFinite(explicitDuration) && explicitDuration >= 0) out.durationMs = explicitDuration;
  else if (d.duration && typeof d.duration === 'object') {
    const seconds = Number(d.duration.secs ?? d.duration.seconds ?? 0);
    const nanos = Number(d.duration.nanos ?? d.duration.nanoseconds ?? 0);
    const durationMs = seconds * 1000 + nanos / 1_000_000;
    if (Number.isFinite(durationMs) && durationMs >= 0) out.durationMs = durationMs;
  }
  return out;
}

/**
 * The one place Pi maps a native tool name to a normalized presentation family;
 * `null` keeps a tool on the bounded structured fallback.
 */
function piToolFamily(toolName: string): 'command' | 'file-read' | 'search' | 'web' | null {
  switch (String(toolName || '').toLowerCase()) {
    case 'bash':
    case 'shell':
    case 'command':
    case 'interactive_bash':
      return 'command';
    case 'read':
      return 'file-read';
    case 'grep':
    case 'glob':
    case 'find':
    case 'list':
    case 'ls':
      return 'search';
    case 'webfetch':
    case 'websearch':
      return 'web';
    default:
      return null;
  }
}

/**
 * Pi tool call/result → the canonical normalized family.
 *
 * Shared by BOTH Pi surfaces (the resume adapter's live/history mapping and the
 * live bridge in adapter-pi/src/bridge.ts) so neither invents its own parsing.
 * `details` is absent on a still-running call, which yields the call-time fields
 * plus a `running` state.
 */
export function piToolSemantic(
  toolName: string,
  opts: { args?: any; details?: any; text?: string; isError?: boolean; hasResult: boolean },
): ToolSemantic | undefined {
  const family = piToolFamily(toolName);
  if (!family) return undefined;
  const args = opts.args && typeof opts.args === 'object' ? opts.args : {};
  const d = opts.details && typeof opts.details === 'object' ? opts.details : {};
  switch (family) {
    case 'command': {
      // Pi embeds the authoritative code in the result text when `details` has
      // none; reuse the existing enrichment rather than re-deriving it here.
      const exitCode = typeof d.exitCode === 'number'
        ? d.exitCode
        : enrichPiToolResult(toolName, {
            text: opts.text,
            details: opts.details,
            isError: opts.isError,
            args: opts.args,
          }).exitCode;
      const state: ToolCommandState = !opts.hasResult
        ? 'running'
        : d.aborted === true || d.interrupted === true
          ? 'interrupted'
          : exitCode !== undefined
            ? (exitCode === 0 ? 'completed' : 'failed')
            : opts.isError === true
              ? 'failed'
              : 'unknown';
      return boundToolSemantic(commandSemantic({
        command: args.command ?? args.cmd ?? d.command,
        cwd: args.cwd ?? args.workdir ?? d.cwd,
        state,
        stdout: boundedStream(d.stdout),
        stderr: boundedStream(d.stderr),
      }));
    }
    case 'file-read':
      return boundToolSemantic(fileReadSemantic({
        path: args.path ?? args.file_path ?? args.filePath ?? d.path,
        startLine: typeof args.offset === 'number' ? args.offset + 1 : d.startLine,
        preview: opts.hasResult ? (d.content ?? opts.text) : undefined,
        totalLines: d.totalLines ?? d.lines,
        previewTruncated: d.truncation?.truncated === true || d.truncated === true,
      }));
    case 'search': {
      const groups: (ToolSearchGroup | undefined)[] = [];
      const files = Array.isArray(d.files) ? d.files : Array.isArray(d.matches) ? d.matches : [];
      for (const file of files) {
        groups.push(typeof file === 'string'
          ? searchGroup({ path: file })
          : searchGroup({ path: file?.path, matchCount: file?.count, matches: file?.matches }));
      }
      return boundToolSemantic(searchSemantic({
        query: args.pattern ?? args.query ?? args.name,
        scope: args.path ?? args.glob ?? args.dir,
        matchCount: d.matchCount,
        fileCount: d.fileCount ?? (files.length || undefined),
        groups,
      }));
    }
    case 'web':
      return boundToolSemantic(webSemantic({
        query: args.query,
        url: args.url,
        results: Array.isArray(d.results) ? d.results : undefined,
      }));
  }
}

/** Pi owns this native-name mapping; clients consume only the canonical semantic class. */
export function piToolDisplayClass(toolName: string): ToolDisplayClass {
  const name = String(toolName || '').toLowerCase();
  if (/^(bash|shell|exec|command|interactive_bash)$/.test(name)) return 'execute';
  if (/(^|[_-])(edit|write|patch|create|delete|move|rename)([_-]|$)/.test(name)) return 'edit';
  if (
    /^(read|grep|glob|find|list|ls|webfetch|websearch|view_image)$/.test(name)
    || /(^|[_-])(read|grep|glob|search|fetch|list|query|diagnostic|symbols)([_-]|$)/.test(name)
    || /directory_tree/.test(name)
  ) return 'lookup';
  return 'other';
}

/** Recover a file path from a unified-diff `+++ b/<path>` (or `+++ <path>`) header. */
function pathFromDiff(diff: string): string | undefined {
  const m = /^\+\+\+ (?:[ab]\/)?(.+)$/m.exec(diff);
  const p = m?.[1]?.trim();
  return p && p !== '/dev/null' ? p : undefined;
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return content
      .map((c: any) => (typeof c === 'string' ? c : c?.type === 'text' ? c.text : ''))
      .join('');
  return '';
}

function contentImageCount(content: unknown): number {
  return Array.isArray(content)
    ? content.filter((block: any) => block?.type === 'image').length
    : 0;
}

function piCurrentModelFromNative(model: any, thinkingLevel?: unknown): SessionInfo['currentModel'] | undefined {
  const modelID = model?.id ?? model?.modelID ?? model?.model;
  if (typeof modelID !== 'string' || !modelID) return undefined;
  const effort = normalizePiThinkingLevel(thinkingLevel ?? model?.thinkingLevel ?? model?.reasoningEffort);
  return {
    providerID: String(model.provider ?? model.providerID ?? ''),
    modelID,
    ...(effort ? { reasoningEffort: effort } : {}),
  };
}

function piModelOption(model: any, currentEffort?: string, catalog?: PiThinkingCatalog): ModelOption | undefined {
  const modelID = model?.id ?? model?.modelID;
  if (typeof modelID !== 'string' || !modelID) return undefined;
  const option: ModelOption = {
    providerID: String(model.provider ?? model.providerID ?? ''),
    modelID,
    label: String(model.name ?? model.label ?? modelID),
  };
  const efforts = piThinkingEfforts(model, catalog);
  if (efforts?.length) {
    option.reasoningEfforts = efforts;
    if (currentEffort && efforts.some((e) => e.effort === currentEffort)) option.defaultReasoningEffort = currentEffort;
  }
  const contextWindow = piCatalogContextWindow(model);
  if (contextWindow !== undefined) option.contextWindow = contextWindow;
  return option;
}

/** The window the runtime's own Model object states (`contextWindow`, the figure Pi and omp also
 *  compact against; captured on Pi 1.6.0 and omp 19.1.0). A missing or non-positive value is
 *  unknown, never a default. */
export function piCatalogContextWindow(model: any): number | undefined {
  const value = model?.contextWindow;
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

type PiSessionSurface = { model?: string; currentModel?: SessionInfo['currentModel']; thinkingLevel?: string };

function readSessionSurface(rt: PiDialectRuntime, file: string): PiSessionSurface {
  try {
    const st = statSafe(file);
    if (!st) return {};
    const maxTail = rt.nameScanBytes;
    const tail = readTextTail(file, st.size, maxTail);
    const tailSurface = scanSessionSurface(tail.split('\n'), rt.dialect);
    if ((tailSurface.model || tailSurface.currentModel) || st.size <= maxTail) return tailSurface;
    // Fallback for tiny/early files that only have header-ish model metadata. Latest model/thinking
    // changes are intentionally taken from the bounded tail to keep roster polling cheap. If the tail
    // only reported a thinking-level change, combine it with the head's model instead of dropping it.
    const head = readTextHead(file, Math.min(st.size, 64 * 1024));
    const headSurface = scanSessionSurface(head.split('\n'), rt.dialect);
    if (headSurface.currentModel && tailSurface.thinkingLevel) {
      return { ...headSurface, currentModel: { ...headSurface.currentModel, reasoningEffort: tailSurface.thinkingLevel } };
    }
    return headSurface;
  } catch {
    return {};
  }
}

function scanSessionSurface(lines: string[], dialect: PiDialect): PiSessionSurface {
  let currentModel: SessionInfo['currentModel'];
  let modelLabel: string | undefined;
  let thinkingLevel: string | undefined;
  const applyModel = (model: any, label?: string) => {
    const next = piCurrentModelFromNative(model, thinkingLevel);
    if (!next) return;
    currentModel = next;
    modelLabel = label ?? String(model?.name ?? model?.label ?? model?.modelID ?? model?.id ?? model?.model ?? next.modelID);
  };
  for (const line of lines) {
    if (!line.trim()) continue;
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    // omp records the selector beside the level it resolved to (`configured: 'auto'`).
    const level = (obj?.type === 'thinking_level_change' ? piThinkingSelector(obj) : undefined)
      ?? normalizePiThinkingLevel(obj?.thinkingLevel ?? obj?.thinking_level ?? obj?.data?.thinkingLevel);
    if (obj?.type === 'thinking_level_change' && level) {
      thinkingLevel = level;
      if (currentModel) currentModel = { ...currentModel, reasoningEffort: level };
      continue;
    }
    if (level && !thinkingLevel) thinkingLevel = level;
    if (obj?.type === 'model_change') {
      // pi records {provider, modelId}; omp records a combined `provider/modelId` string — the
      // dialect owns the split.
      const parsed = dialect.parseModelChange(obj);
      applyModel({ provider: parsed.provider, id: parsed.id }, typeof parsed.label === 'string' ? parsed.label : undefined);
    } else if (obj?.type === 'message' && obj.message?.role === 'assistant') {
      applyModel({ provider: obj.message.provider, id: obj.message.model }, obj.message.modelName);
    } else if (obj?.model) {
      applyModel(obj.model);
    } else if (obj?.currentModel) {
      applyModel(obj.currentModel);
    }
  }
  return { model: modelLabel, currentModel, thinkingLevel };
}

interface PiTitleFacts {
  headerName?: string;
  native?: string; nativeOffset?: number;
  legacy?: string; legacyOffset?: number;
  firstPrompt?: string; firstPromptOffset?: number;
  createdAt?: number; messageAt?: number; messageOffset?: number;
}
const piTitleCaches = new WeakMap<PiDialectRuntime, SessionTitleCache<PiTitleFacts>>();
async function readSessionTitle(rt: PiDialectRuntime, file: string, signal?: AbortSignal): Promise<string | undefined> {
  const naming = await readSessionNaming(rt, file, signal);
  return naming.titlePending ? undefined : naming.title;
}
async function readSessionNaming(rt: PiDialectRuntime, file: string, signal?: AbortSignal): Promise<{ title: string; titlePending: boolean; activityPending: boolean; activityAt?: number }> {
  let cache = piTitleCaches.get(rt);
  if (!cache) {
    cache = new SessionTitleCache<PiTitleFacts>(() => ({}), (row, facts, offset) => {
      if (row.type === 'session') facts.createdAt = nativeTimeMs(row.timestamp);
      // Native renames append metadata without advancing conversation activity.
      if (row.type === 'message' && (row.message?.role === 'user' || row.message?.role === 'assistant')) {
        const at = nativeTimeMs(row.message.timestamp) ?? nativeTimeMs(row.timestamp);
        if (at !== undefined && offset >= (facts.messageOffset ?? -1)) {
          facts.messageAt = at;
          facts.messageOffset = offset;
        }
      }
      // The formats belong to their dialect. An explicit empty value is a clear.
      if (row.type === 'session_info' && rt.dialect.titleEntryTypes.includes('session_info') && typeof row.name === 'string') {
        if (offset >= (facts.legacyOffset ?? -1)) { facts.legacy = row.name; facts.legacyOffset = offset; }
      } else if (rt.dialect.toolId !== 'pi' && rt.dialect.titleEntryTypes.includes(String(row.type)) && typeof row.title === 'string') {
        if (offset >= (facts.nativeOffset ?? -1)) { facts.native = row.title; facts.nativeOffset = offset; }
      }
      else if (row.type === 'session') {
        const name = row.name ?? row.sessionName;
        if (typeof name === 'string') facts.headerName = name;
      }
      if (offset < (facts.firstPromptOffset ?? Infinity) && row.type === 'message') {
        const prompt = mapPiMessage(row.message).find((message) => message.type === 'user-message');
        if (prompt?.type === 'user-message') {
          const content = row.message?.content;
          const text = row.message?.role === 'user' && Array.isArray(content)
            ? content.filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
              .map((part: any) => part.text).filter((text: string) => !isSessionInstruction(text)).join('\n')
            : prompt.text;
          if (!isSessionInstruction(text)) {
            const preview = sessionPromptPreview(text);
            if (preview) { facts.firstPrompt = preview; facts.firstPromptOffset = offset; }
          }
        }
      }
    }, undefined, {
      tail: true,

    });
    piTitleCaches.set(rt, cache);
  }
  const { facts, complete, coverage } = await cache.readResult(file, signal);
  const activityKnown = coverage.complete || coverage.previouslyComplete
    || (facts.messageOffset !== undefined && facts.messageOffset >= coverage.tailFrom);
  const firstPrompt = (facts.firstPromptOffset ?? Infinity) < coverage.headThrough ? facts.firstPrompt : undefined;
  return {
    title: (facts.native ?? (rt.dialect.toolId === 'pi' || complete ? facts.legacy : undefined) ?? facts.headerName) || firstPrompt || '',
    titlePending: !complete,
    activityPending: !activityKnown,
    activityAt: activityKnown ? facts.messageAt ?? facts.createdAt : undefined,
  };
}

function readSessionName(rt: PiDialectRuntime, file: string): string | undefined {
  try {
    const st = statSafe(file);
    if (!st) return undefined;
    const maxTail = rt.nameScanBytes;
    const tail = readTextTail(file, st.size, maxTail);
    let latest: string | undefined;
    let sawLatest = false;
    let legacy: string | undefined;
    let fallback: string | undefined;
    for (const line of tail.split('\n')) {
      if (!line.trim()) continue;
      let obj: any;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      // The dialect's title entries are the authoritative renames: pi appends session_info {name};
      // omp owns the durable `title` slot plus `title_change` events. Both are last-write-wins.
      let titleEntry: string | undefined;
      let sawTitleEntry = false;
      if (rt.dialect.titleEntryTypes.includes('session_info') && obj?.type === 'session_info' && typeof obj.name === 'string') {
        legacy = obj.name;
      } else if (rt.dialect.titleEntryTypes.includes(String(obj?.type)) && typeof obj?.title === 'string') {
        titleEntry = obj.title;
        sawTitleEntry = true;
      }
      if (sawTitleEntry) { latest = titleEntry; sawLatest = true; }
      else if (obj?.type === 'session' && !fallback && (typeof obj?.name === 'string' || typeof obj?.sessionName === 'string')) {
        fallback = obj.name || obj.sessionName || undefined;
      }
    }
    if (sawLatest) return latest || undefined;
    if (legacy !== undefined) return legacy || undefined;
    if (fallback || st.size <= maxTail) return fallback;
    const head = readTextHead(file, Math.min(st.size, 64 * 1024));
    for (const line of head.split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj?.type === 'session' && (typeof obj?.name === 'string' || typeof obj?.sessionName === 'string')) return obj.name || obj.sessionName || undefined;
        // omp's leading `title` slot sits before the session header, so a file with no name-ish
        // field at all still surfaces its durable title.
        if (rt.dialect.titleEntryTypes.includes(String(obj?.type)) && typeof obj?.title === 'string' && obj.title) return obj.title;
      } catch {
        continue;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function materializePiSessionFile(
  rt: PiDialectRuntime,
  file: string,
  cwd: string,
  sessionId?: string,
  title?: string,
  nativeState?: Pick<PiRpcSessionState, 'model' | 'thinkingLevel' | 'configuredThinkingLevel'>,
): void {
  try {
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        JSON.stringify({
          type: 'session',
          version: 3,
          id: sessionId || baseName(file).replace(/\.jsonl$/, '').split('_').pop() || `cosyncing-${Date.now()}`,
          timestamp: new Date().toISOString(),
          cwd,
        }) + '\n',
      );
    }
    const name = title?.trim();
    // A zero-turn native process can acknowledge set_session_name and still exit before persisting
    // it. Materialize only that ACKNOWLEDGED title, using the dialect's own durable row shape.
    if (name && readSessionName(rt, file) !== name) {
      const isSessionInfo = rt.dialect.createTimeTitle === 'session_info';
      writeFileSync(
        file,
        JSON.stringify({
          type: isSessionInfo ? 'session_info' : 'title_change',
          id: `cosyncing-name-${Date.now()}`,
          parentId: null,
          timestamp: new Date().toISOString(),
          ...(isSessionInfo ? { name } : { title: name, source: 'user', trigger: 'manual' }),
        }) + '\n',
        { flag: 'a' },
      );
    }
    // The same zero-turn gap applies to set_model/set_thinking_level. Persist the native state
    // returned by get_state so the immediately-following resume process cannot fall back to a
    // different global default before the first prompt.
    const selected = piCurrentModelFromNative(nativeState?.model, piThinkingSelector(nativeState));
    const durable = readSessionSurface(rt, file).currentModel;
    if (
      selected?.modelID
      && (
        durable?.providerID !== selected.providerID
        || durable?.modelID !== selected.modelID
        || durable?.reasoningEffort !== selected.reasoningEffort
      )
    ) {
      const modelEntryId = `cosyncing-model-${Date.now()}`;
      writeFileSync(
        file,
        JSON.stringify({
          type: 'model_change',
          id: modelEntryId,
          parentId: null,
          timestamp: new Date().toISOString(),
          provider: selected.providerID,
          modelId: selected.modelID,
          model: selected.providerID ? `${selected.providerID}/${selected.modelID}` : selected.modelID,
          resolvedModelIsFallback: false,
        }) + '\n',
        { flag: 'a' },
      );
      if (selected.reasoningEffort) {
        writeFileSync(
          file,
          JSON.stringify({
            type: 'thinking_level_change',
            id: `cosyncing-thinking-${Date.now()}`,
            parentId: modelEntryId,
            timestamp: new Date().toISOString(),
            // omp's own shape for auto mode: the level it resolved to, and `auto` as the selector.
            ...(selected.reasoningEffort === 'auto'
              ? { thinkingLevel: normalizePiThinkingLevel(nativeState?.thinkingLevel) ?? null, configured: 'auto' }
              : { thinkingLevel: selected.reasoningEffort, configured: null }),
          }) + '\n',
          { flag: 'a' },
        );
      }
    }
  } catch {
    /* createSession will still return the native path; discovery may pick it up after the first turn */
  }
}

/**
 * The AUTHORITATIVE working dir: the session JSONL's `session` record
 * (`{"type":"session", ..., "cwd":"/abs/path"}`). omp prepends a leading `title` slot BEFORE that
 * header, so the scan takes the first `session` entry rather than assuming line one. We use this
 * instead of decoding the dash-mangled directory name, which is lossy (`-`→`/`) and wrong for any
 * path containing a hyphen — that bug silently broke ALL file I/O and could even spawn the CLI in
 * an unrelated directory.
 */
function readSessionCwd(file: string): string | undefined {
  try {
    for (const line of readTextHead(file, 64 * 1024).split('\n')) {
      if (!line.trim()) continue;
      let obj: any;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj?.type !== 'session') continue;
      const cwd = obj?.cwd;
      return typeof cwd === 'string' && cwd ? cwd : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function readTextHead(file: string, maxBytes: number): string {
  const fd = openRegularFileSync(file);
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.toString('utf8', 0, n);
  } finally {
    closeSync(fd);
  }
}

function readTextTail(file: string, size: number, maxBytes: number): string {
  const start = Math.max(0, size - maxBytes);
  const len = size - start;
  const fd = openRegularFileSync(file);
  try {
    const buf = Buffer.alloc(len);
    const n = readSync(fd, buf, 0, len, start);
    const text = buf.toString('utf8', 0, n);
    if (start === 0) return text;
    const firstBreak = text.indexOf('\n');
    return firstBreak >= 0 ? text.slice(firstBreak + 1) : '';
  } finally {
    closeSync(fd);
  }
}

/** Filesystem-safe, length-bounded inbox name; degenerate inputs ('.', '..', '', whitespace) → 'file'. */
function sanitizeFileName(name: string): string {
  let base = baseName(String(name)).replace(/[^\w.\- ]+/g, '_').trim();
  if (!base || base === '.' || base === '..') base = 'file';
  if (base.length > 200) {
    const ext = extname(base).slice(0, 20);
    base = base.slice(0, 200 - ext.length) + ext;
  }
  return base;
}

function safeReaddir(p: string): string[] {
  try {
    return readdirSync(p);
  } catch {
    return [];
  }
}
interface PiSessionFile {
  file: string;
  parentFile?: string;
}

const MAX_PI_SUBAGENT_DEPTH = 16;
const MAX_PI_SESSION_FILES = 4096;

/**
 * Discover ordinary Pi/OMP transcripts plus OMP's persisted subagent tree.
 *
 * A parent `<dir>/<name>.jsonl` owns children in `<dir>/<name>/<AgentId>.jsonl`;
 * a child repeats the same layout for its descendants. Only that exact sibling
 * relationship is traversed. `lstat` keeps symlinked files/directories out, and
 * fixed depth/file ceilings keep an attacker-controlled session tree bounded.
 */
async function discoveryEventLoopTurn(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Session discovery aborted.');
  }
  await new Promise<void>((resolve) => { setImmediate(resolve); });
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Session discovery aborted.');
  }
}

async function piSessionFiles(root: string, signal?: AbortSignal): Promise<PiSessionFile[]> {
  const out: PiSessionFile[] = [];
  let examined = 0;
  const cooperate = async (): Promise<void> => {
    examined += 1;
    if (examined % 32 === 0) await discoveryEventLoopTurn(signal);
  };
  const addTree = async (
    file: string,
    parentFile: string | undefined,
    depth: number,
  ): Promise<void> => {
    await cooperate();
    if (out.length >= MAX_PI_SESSION_FILES) return;
    const st = lstatSafe(file);
    if (!st?.isFile() || st.isSymbolicLink()) return;
    out.push({ file, ...(parentFile ? { parentFile } : {}) });
    if (depth >= MAX_PI_SUBAGENT_DEPTH || out.length >= MAX_PI_SESSION_FILES) return;
    const childDir = file.slice(0, -'.jsonl'.length);
    const childDirStat = lstatSafe(childDir);
    if (!childDirStat?.isDirectory() || childDirStat.isSymbolicLink()) return;
    for (const name of safeReaddir(childDir).sort()) {
      if (!name.endsWith('.jsonl') || name.includes('.bak')) continue;
      await addTree(join(childDir, name), file, depth + 1);
      if (out.length >= MAX_PI_SESSION_FILES) return;
    }
  };

  for (const entry of safeReaddir(root)) {
    await cooperate();
    const full = join(root, entry);
    const st = lstatSafe(full);
    if (!st) continue;
    if (st.isFile() && !st.isSymbolicLink() && entry.endsWith('.jsonl')) {
      await addTree(full, undefined, 0);
    }
    else if (
      st.isDirectory()
      && !st.isSymbolicLink()
      // A root-level transcript may own its subagent directory directly under the
      // sessions root. `addTree` already traversed it from the sibling JSONL.
      && !lstatSafe(`${full}.jsonl`)?.isFile()
    ) {
      for (const file of safeReaddir(full).sort()) {
        if (!file.endsWith('.jsonl') || file.includes('.bak')) continue;
        await addTree(join(full, file), undefined, 0);
        if (out.length >= MAX_PI_SESSION_FILES) return out;
      }
    }
    if (out.length >= MAX_PI_SESSION_FILES) return out;
  }
  return out;
}

/** Exact structural owner for `<parent-without-.jsonl>/<child>.jsonl`. */
function piParentSessionFile(file: string): string | undefined {
  const candidate = `${dirname(file)}.jsonl`;
  const st = lstatSafe(candidate);
  return st?.isFile() && !st.isSymbolicLink() ? candidate : undefined;
}
function lstatSafe(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
}
function statSafe(p: string) {
  try {
    return statSync(p);
  } catch {
    return undefined;
  }
}

/** Native roster identity from the bounded session header prefix. */
function readSessionNativeId(file: string): string | undefined {
  try {
    const st = statSafe(file);
    if (!st?.isFile()) return undefined;
    const head = readTextHead(file, Math.min(st.size, 64 * 1024));
    for (const line of head.split('\n')) {
      if (!line.trim()) continue;
      let row: any;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (row?.type !== 'session') continue;
      const id = typeof row.id === 'string' ? row.id.trim() : '';
      return id && id.length <= 512 ? id : undefined;
    }
  } catch {
    /* malformed or raced session headers do not earn a native identity */
  }
  return undefined;
}
const HISTORY_SOURCE_REWRITE_PREFIX_BYTES = 1024;

interface PiHistoryFileSnapshot {
  buffer: Buffer;
  identity: HistorySourceIdentity;
}

function piHistoryIdentity(
  path: string,
  stat: ReturnType<typeof fstatSync>,
  prefix: Uint8Array,
): HistorySourceIdentity {
  return {
    sourceId: `${path}:${stat.dev}:${stat.ino}`,
    revision: `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`,
    appendPosition: Number(stat.size),
    rewriteToken: createHash('sha256')
      .update(prefix)
      .digest('base64url'),
  };
}

function samePiHistoryStat(
  left: ReturnType<typeof fstatSync>,
  right: ReturnType<typeof fstatSync>,
): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs;
}

/** Read bytes, metadata, and rewrite prefix from one descriptor, then prove the path still names
 *  that descriptor. An atomic rename between byte read and identity capture retries instead of
 *  binding old correlation/offset state to a replacement inode. */
function readPiHistoryFileSnapshot(
  path: string,
  afterReadForTest?: () => void,
): PiHistoryFileSnapshot {
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    let fd: number | undefined;
    try {
      fd = openRegularFileSync(path, { noFollow: true });
      const before = fstatSync(fd);
      const buffer = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < buffer.length) {
        const bytes = readSync(fd, buffer, offset, buffer.length - offset, offset);
        if (bytes <= 0) break;
        offset += bytes;
      }
      const after = fstatSync(fd);
      afterReadForTest?.();
      const pathStat = statSync(path);
      if (offset !== buffer.length || !samePiHistoryStat(before, after) || !samePiHistoryStat(after, pathStat)) {
        continue;
      }
      const prefix = buffer.subarray(0, Math.min(HISTORY_SOURCE_REWRITE_PREFIX_BYTES, buffer.length));
      return { buffer, identity: piHistoryIdentity(path, after, prefix) };
    } catch (error) {
      lastError = error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Pi history source changed while being read');
}

/** Deterministic seam for the atomic-replacement regression; not re-exported from the package. */
export function readPiHistoryFileSnapshotForTest(
  path: string,
  afterFirstRead: () => void,
): { raw: string; identity: HistorySourceIdentity } {
  let invoked = false;
  const snapshot = readPiHistoryFileSnapshot(path, () => {
    if (invoked) return;
    invoked = true;
    afterFirstRead();
  });
  return { raw: snapshot.buffer.toString('utf8'), identity: snapshot.identity };
}

function fileHistorySourceIdentity(path: string): HistorySourceIdentity | undefined {
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd: number | undefined;
    try {
      fd = openRegularFileSync(path, { noFollow: true });
      const before = fstatSync(fd);
      const prefix = Buffer.alloc(Math.min(HISTORY_SOURCE_REWRITE_PREFIX_BYTES, before.size));
      let offset = 0;
      while (offset < prefix.length) {
        const bytes = readSync(fd, prefix, offset, prefix.length - offset, offset);
        if (bytes <= 0) break;
        offset += bytes;
      }
      const after = fstatSync(fd);
      const pathStat = statSync(path);
      if (offset !== prefix.length || !samePiHistoryStat(before, after) || !samePiHistoryStat(after, pathStat)) {
        continue;
      }
      return piHistoryIdentity(path, after, prefix);
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return undefined;
}
// node:path basename/dirname handle BOTH `/` and `\` on Windows (and `/` on POSIX), so these work
// for session paths (built with join → native sep) and for cwds reported by Pi on any platform.
function baseName(p: string): string {
  return basename(p) || p;
}
function baseDir(p: string): string {
  return basename(dirname(p));
}
/** The executable a ready runtime qualified, or null. */
function readyExecutable(readiness: PiEngineReadiness): string | null {
  return readiness.ready ? readiness.executable ?? null : null;
}

/** Absolute path to the dialect binary, or null. The readiness hook owns the resolution (PATH,
 *  env override, shebang interpreter) so the engine spawns exactly what the gate validated. */
async function resolveBin(rt: PiDialectRuntime): Promise<string | null> {
  try {
    return readyExecutable(await rt.hooks.readiness());
  } catch {
    return null;
  }
}

/**
 * Translate this dialect's own path overrides back to the native Pi-family variables.
 *
 * Pi (1.6.0) and omp (19.1.0) both read PI_CODING_AGENT_SESSION_DIR as the directory a
 * `--session` child writes new files to, a fork's copy included, ahead of the opened file's own
 * directory. The broker's environment can carry that variable for the OTHER dialect: Pi's store,
 * while omp's comes from COSYNCING_OMP_SESSIONS_ROOT. Passed through, an omp fork landed in Pi's
 * store, outside every path omp's session ids may name, so the new session could not be opened.
 * A child gets this dialect's own sessions root override, or no value at all.
 */
function piProcessEnv(rt: PiDialectRuntime, extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra };
  if (rt.agentDirOverride) env.PI_CODING_AGENT_DIR = rt.agentDir;
  if (rt.sessionsRootOverride) env.PI_CODING_AGENT_SESSION_DIR = rt.sessionsRootOverride;
  else delete env.PI_CODING_AGENT_SESSION_DIR;
  return env;
}

/** Launch the exact file discovery selected, including npm's Windows .cmd shim. */
/**
 * End a Pi child, and mean it on Windows.
 *
 * A Windows npm launcher runs as `cmd.exe /c pi.cmd`, so the process this adapter holds is the
 * SHELL, not Pi. `kill()` takes the wrapper and leaves the `node.exe` actually running Pi alive —
 * still holding the session file and this broker's pipes. A native Phase 6 lane found exactly that:
 * the wrapper gone, Pi still running twenty minutes later, and the probe unable to exit because the
 * surviving grandchild held its stdio open. Every closed Drive session leaked one.
 *
 * Closing stdin is how Pi is ASKED to leave — its RPC mode shuts down on input end — and the tree
 * kill is what makes it true when it does not. On POSIX the tree kill is the same signal `kill()`
 * would have sent, so nothing changes there.
 */
async function endPiChild(
  proc: { pid: number; exited: Promise<unknown>; exitCode: number | null; kill: () => void; stdin?: unknown },
  graceMs = 1_000,
): Promise<void> {
  const stdin = proc.stdin as { end?: () => void } | undefined;
  try { stdin?.end?.(); } catch { /* already closed */ }
  await Promise.race([proc.exited.catch(() => undefined), Bun.sleep(graceMs)]);
  if (proc.exitCode !== null) return;
  try { terminateHostProcessTree(proc.pid, true); } catch { /* already gone */ }
  try { proc.kill(); } catch { /* already gone */ }
  await Promise.race([proc.exited.catch(() => undefined), Bun.sleep(graceMs)]);
}

async function spawnPi<
  const In extends Bun.SpawnOptions.Writable,
  const Out extends Bun.SpawnOptions.Readable,
  const Err extends Bun.SpawnOptions.Readable,
>(
  dialect: PiDialect,
  executable: string,
  args: readonly string[],
  options: Bun.SpawnOptions.SpawnOptions<In, Out, Err>,
): Promise<Bun.Subprocess<In, Out, Err>> {
  const sessionIndex = args.indexOf('--session');
  const sessionFile = sessionIndex >= 0 ? args[sessionIndex + 1] : args.find((arg) => arg.startsWith('--session='))?.slice(10);
  if (sessionFile) await assertNoPiNativeOwner(sessionFile, dialect.displayName);
  const env = (options?.env ?? process.env) as Readonly<Record<string, string | undefined>>;
  const invocation = resolveInvocation(executable, { env, platform: process.platform });
  if (!invocation) throw new Error(`${dialect.displayName} executable is no longer available: ${executable}`);
  return bunSpawnResolvedInvocation(invocation, args, options);
}

function shellQuote(s: string): string {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}
