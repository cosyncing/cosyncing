/**
 * cosyncing broker — Bun single-binary daemon.
 * - Aggregates per-tool adapters into one session roster.
 * - Owns one connection per session and fans it out over WebSocket (Hub).
 * - Serves the web client.
 *
 * Run: `bun run packages/typescript/broker/src/runtime/runtime.ts`  (or `bun run broker`)
 * Source-development env: PORT (7734), COSYNCING_MACHINE, OPENCODE_URL.
 */
import { assertSupportedBrokerHost } from './assert-supported-host.ts';
import { canSendBackgroundMessage } from '../sessions/background-compatibility.ts';
import os from 'node:os';
import { appendFileSync, closeSync, createReadStream, fstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { Server, ServerWebSocket } from 'bun';
import {
  AgentRegistry,
  BROKER_CONTRACT,
  ControlRefusedError,
  DRIVE_ATTACH_REASONS,
  evaluateBrokerClientCompatibility,
  isAgentOwnedSessionError,
  isHistorySnapshotRefusal,
  isNativeSessionRenameUnsupportedError,
  isNativeSessionUnresumableError,
  isOwnershipConflictError,
  OwnershipConflictError,
  isSessionCreateTemporarilyUnavailableError,
  isSessionNotFoundError,
  isWindowsAbsolutePath,
  posixPathFromWslShare,
  SessionCreateTemporarilyUnavailableError,
  wslDistroName,
  type AggregatedMachines,
  type AgentMessage,
  type AttachMode,
  type BrokerClientCompatibility,
  type BrokerErrorCode,
  type ClientContractIdentity,
  type DriveAttachReason,
  type HistorySourceIdentity,
  type CommandResult,
  type MachineRoster,
  type ModelOption,
  type ModelSelection,
  type ModeOption,
  type PlanActionInput,
  type ScheduleAction,
  type ScheduleCron,
  type ScheduleOutcome,
  type ScheduleRecord,
  type ScheduleRepeat,
  type ScheduleRetryPolicy,
  type ScheduleUpdate,
  type SessionConnection,
  type SessionInfo,
  type SessionOwnerRevision,
} from '@cosyncing/adapter-api';
import { OpenCodeAdapter } from '@cosyncing/adapter-opencode';
import { inspectPiBridgeAsset, PiAdapter, type PiBridgeAssetInspection } from '@cosyncing/adapter-pi';
import {
  currentOmpRuntimeReadiness,
  inspectOmpBridgeAsset,
  inspectOmpPathCollision,
  OmpAdapter,
  OMP_DIALECT,
  isOmpVerifiedVersion,
  ompVerifiedVersionsText,
} from '@cosyncing/adapter-omp';
import { ReasonixAdapter } from '@cosyncing/adapter-reasonix';
import { GrokAdapter } from '@cosyncing/adapter-grok';
import { ClineAdapter, clineManagedHubPort } from '@cosyncing/adapter-cline';
import { KiloAdapter } from '@cosyncing/adapter-kilocode';
import {
  CodexAdapter,
  codexLiveSyncEnabled,
  createCodexConfigFreshnessProbe,
  queryCodexLoadedThreadActivitiesStrict,
  readCodexDaemonVersion,
  readCodexDaemonReceiptFingerprint,
  restartCodexDaemon,
  inspectCodexDaemonHealth,
  stopCodexDaemonEnsureProcess,
} from '@cosyncing/adapter-codex';
import { ClaudeAdapter, claudeSessionId, installClaudeHooks, uninstallClaudeHooks, claudeHooksInstalled, claudeHooksSettingsPath, isClaudeTranscriptPathAllowed, readLatestModel, readLatestPermissionMode, modelAlias } from '@cosyncing/adapter-claude';
import { ClaudeModService } from '../sessions/claude-mod-service.ts';
import { routeModAnswer, routeModApprove, routeModRejectQuestion } from '../sessions/mod-client-messages.ts';
import { findClaudeTranscript } from '../sessions/claude-transcript-locator.ts';
import { KimiAdapter } from '@cosyncing/adapter-kimi';
import { DshAdapter } from '@cosyncing/adapter-dsh';
import { AgyAdapter } from '@cosyncing/adapter-antigravity';
import { Hub, liveOverlapKey, liveOverlapTextLength, type Client, type ManagedConn, type WireEvent } from '../sessions/hub.ts';
import { authoritativeLiveOwners, overlayAuthoritativeOwner } from '../roster/roster-overlay.ts';
import {
  createRosterPublicationBoundary,
  NativeIncarnationPublicationAuthority,
} from '../roster/roster-publication.ts';
import { SharedDraftStore } from '../sessions/draft-store.ts';
import {
  FsBrowseError,
  DEFAULT_FS_READ_CAP_BYTES,
  listFolders,
  readSessionDirectory,
  readSessionFile,
  prepareSessionDownload,
  readSessionStat,
  type FileReach,
} from '../artifacts/fs-browse.ts';
import { searchSessionFiles } from '../artifacts/fs-search.ts';
import { attachmentContentDisposition } from '../artifacts/download-headers.ts';
import { DownloadRangeError, ifRangeMatches, parseDownloadRange } from '../artifacts/fs-browse.ts';
import { normalizePiBridgeThinkingLevel, PiBridgeRegistry, PiBridgePayloads, PiBridgePayloadError } from '@cosyncing/adapter-pi';
import { ClaudeHooksRegistry } from '@cosyncing/adapter-claude';
import { HISTORY_WEBSOCKET_OPTIONS } from '../transport/http-contracts.ts';
import { sendJson, withJsonCompression } from '../transport/json-egress.ts';
import { ServerRoutes, RouteProofError, withServerRouteOrigins } from '../connections/server-routes.ts';
import { StorageService, StorageOperationError } from '../storage/storage-service.ts';
import {
  acceptsGzip,
  filterSessionsByWindow,
  ifNoneMatchMatches,
  jsonMaybe,
  parseSessionWindowMs,
  rosterRepresentationIsReusable,
  sessionWindowRepresentationExpiry,
} from '../roster/roster-http.ts';
import { RosterRevisionStore } from '../roster/roster-revision.ts';
import {
  ROSTER_COVERAGE_COMPLETE,
  RosterSweepCache,
  unconfirmedBackends,
  withheldBackends,
  type RosterSweepAnswer,
} from '../roster/roster-sweep-cache.ts';
import {
  ArtifactStore,
  artifactCacheRoot,
  type ArtifactAuthorizationScope,
  type AuthorizedArtifactInteraction,
} from '../artifacts/artifact-store.ts';
import { SessionOutboxDispatcher } from '../artifacts/session-outbox.ts';
import { buildDiffRefMessage, INLINE_DIFF_CAP } from '../sessions/diff-reference.ts';
import { assertR2ActionsSafe, consumeConfirmNonce, deriveSessionRevision, getR2Action, issueConfirmNonce, r2ActionAvailable, r2EnabledActions, r2MaxBytes, reserveR2RateSlot } from '../security/r2-policy.ts';
import { runTranscriptExport, sweepTranscriptExportWorkRoot, transcriptExportWorkRoot } from '../security/r2-export.ts';
import {
  backwardHistoryCursorBoundary,
  capHistoryDelta,
  estimatedClientDecodedBytes,
  HISTORY_FRAME_MAX_DECODED_BYTES,
  historyDelta,
  type HistoryRefresh,
  historyRefresh,
  historyRefreshRequest,
  type HistoryRefreshRefusal,
  cursorDurableHistory,
  holdRunningTurn,
  isPendingToolSlot,
  isCursorDurableMessage,
} from '../sessions/history-delta.ts';
import {
  BoundedTailHistorySnapshotSink,
  type BoundedTailHistoryReplay,
  type CompactHistoryAttach,
  EncodedHistoryPageCache,
  HISTORY_PAGE_CACHE_IDLE_TTL_MS,
  historySourceStillContainsSnapshot,
  IndexedHistoryPageCacheBuilder,
  type HistoryPageCache,
  HistoryPageCachePool,
  historyFitsEncodedPageCache,
  sameHistorySourceIdentity,
  validHistorySourceIdentity,
} from '../sessions/history-page-cache.ts';
import { storedHistoryIndex } from '../sessions/stored-history-index.ts';
import { refreshSessionOptions } from '../sessions/session-options.ts';
import { SessionPinStore, validPins } from '../sessions/session-pin-store.ts';
import { SessionVisibilityStore } from '../sessions/session-visibility-store.ts';
import { SessionMetadataStore } from '../sessions/session-metadata-store.ts';
import {
  getCodexUpdatePolicy,
  getQuotaWarningsEnabled,
  readSetupState,
  setAgentSyncEnabled,
  setCodexDaemonOwnership,
  setCodexUpdatePolicy,
  setQuotaWarningsEnabled,
  setupStateHome,
} from '../installation/setup-state.ts';
import {
  ensureManagedOpencodeServe,
  readManagedOpencodeVersions,
  restartManagedOpencodeRuntime,
  startOpencodeConfigWatch,
  stopOpencodeConfigWatch,
  stopManagedOpencodeServe,
  waitForManagedOpencodeCreateReadiness,
} from '@cosyncing/adapter-opencode';
import './managed-runtime-state.ts';
import { RuntimeUpdateCoordinator } from '../updates/runtime-update.ts';
import {
  applyUpdateJob,
  cancelUpdateJob,
  channelObservation,
  createUpdateJob,
  createUpdatePlan,
  parseUpdateApplyRequestBody,
  parseUpdateJobSubmissionBody,
  parseUpdatePlanRequestBody,
  readUpdateJob,
  reconcileInterruptedUpdates,
  updateCheck,
  updateHistory,
  updateInventory,
  updateManagementStatus,
  type UpdateManagementCaller,
  type UpdateManagementResult,
} from '../updates/update-management.ts';
import { openUpdateManagementHost } from '../updates/update-management-host.ts';
import { createCodexRuntimeUpdateProvider, createOpencodeRuntimeUpdateProvider } from '../updates/runtime-update-providers.ts';
import {
  assertPairingId,
  PAIRING_ACCEPT_MAX_BYTES,
  PairingHttpError,
  type PeerRole,
  tokenHash,
  TransportPairingRegistry,
} from '../transport/transport-pairing.ts';
import { MemoryReplayCache, openTransportEnvelope } from '@cosyncing/transport-wire';
import type { TransportEnvelope } from '@cosyncing/transport';
import {
  scopedUploadIdentity,
  UploadError,
  UploadStaging,
} from '../artifacts/upload-staging.ts';
import {
  dispatchWakePush,
  type WakeRegistrationOwner,
  WakePushError,
  WakePushRegistry,
} from '../transport/push-wake.ts';
import {
  deliverWebPush,
  type WebPushDeliveryDependencies,
  WebPushVapidKeyStore,
  webPushAlertsStartAt,
} from '../transport/web-push.ts';
import {
  authorizeBrokerRoute,
} from '../security/route-authorization.ts';
import { completeAuthorizationProvenanceMigration } from '../security/authorization-provenance-migration.ts';
import {
  aggregatedMachines,
  fetchPeerMachineRoster,
  localMachineRoster,
  parseMachinePeers,
  resolveMachineSession,
  type MachinePeerConfig,
} from '../roster/machine-aggregation.ts';
import { AttentionService } from '../attention/attention-service.ts';
import { attentionSessionView } from '../attention/attention-notification-type.ts';
import { AuthFailureAttentionTracker } from '../attention/attention-policy.ts';
import { BrokerHealthMonitor, type BrokerHealthSnapshot } from './broker-health.ts';
import { BrokerHealthAttentionReconciler } from '../attention/broker-health-attention.ts';
import { DeviceWakeCoalescer } from '../transport/push-wake.ts';
import { createSetupDiagnosisContext } from '../installation/diagnosis-context.ts';
import {
  fetchTokdashQuota,
  TokdashReader,
  tokdashRejectionReason,
  TokdashQuotaEvaluator,
} from '../installation/tokdash-quota.ts';
import {
  checkTokdashReportWindow,
  fetchTokdashDayTokens,
  isTokdashReportDate,
  tokdashRecapUrl,
  withoutProjectNames,
  TokdashReportCache,
} from '../installation/tokdash-report.ts';
import { TokdashReportService } from '../installation/tokdash-report-service.ts';
import { brokerLocalToday } from '../installation/tokdash-report-store.ts';
import { expireQuotaWarnings, reconcileDailyTokenMilestone, reconcileQuotaWarnings } from '../attention/usage-attention.ts';
import { AttentionReminderScheduler } from '../attention/attention-reminder-scheduler.ts';
import {
  isValidTimeZone,
  MAX_SCHEDULED,
  ScheduleMutationError,
  ScheduleStore,
  validateRetryPolicy,
  validateScheduleCron,
} from '../scheduling/schedule-store.ts';
import { ScheduledSendRunner, type ScheduleDeliveryResult } from '../scheduling/schedule-runner.ts';
import {
  CLIENT_REVISION_WITH_ROSTER_COMPLETENESS,
  PRODUCT_IDENTITY,
  type LocalRosterResponse,
} from '@cosyncing/protocol';
import { BUILD_INFO, buildFingerprint } from './build-info.ts';
import { createBrokerClock } from './test-clock.ts';
import { BUN_RUNTIME_OVERRIDE_VARIABLE, currentApplicationIdentity } from './application-identity.ts';
import { serveWebHandoff, WEB_HANDOFF_PATH } from '../artifacts/web-handoff.ts';
import { controlRefusalCode, driveAttachRefusalCode } from '../sessions/client-message-policy.ts';
import { canMutateSession, canPromptSession } from '../sessions/session-owner.ts';
import { ClientHandoffSequencer } from '../sessions/client-handoff-sequencer.ts';
import { APP_MOUNT_PATH, APP_PATH } from '../transport/http-contracts.ts';
import {
  assertBoundedPromptImages,
  ClientMessagePolicyError,
  validatePlanActionRequest,
  validateRequestedAgent,
  modelOffersServiceTier,
  validateRequestedModel,
  validateRequestedPermissionMode,
} from '../sessions/client-message-policy.ts';
import {
  brokerRelaunchCommand,
  detectBrokerServiceBoundary,
  SERVICE_RESTART_EXIT_CODE,
  type BrokerServiceBoundary,
} from './service-boundary.ts';
import { resolveFlutterWebRoot } from './runtime-assets.ts';
import {
  BROKER_LISTEN_HOST,
  inspectBrokerConfig,
  resolveBrokerConfiguration,
  setHttpWorkspaceBrowsingEnabled,
} from './configuration.ts';
import { claudeTrueSyncKillSwitchFrom } from './claude-mod-kill-switch.ts';
import { loadOrCreateBrokerInstance } from './broker-instance.ts';
import { resolveRuntimeCredentials, safeCredentialEqual } from '../security/credentials.ts';
import { MediaPreviewTickets, serveWorkspaceMedia, type MediaPreviewBinding } from '../artifacts/media-preview.ts';
import {
  WsAuthTicketRegistry,
  type WsAuthTicketBinding,
  type WsAuthTicketPrincipal,
} from '../security/ws-auth-tickets.ts';
import { inspectDurableCorruptionEvidence, inspectDurableSchemas } from '../security/durable-state.ts';
import { remoteFilesystemAllowed } from '../sessions/client-message-policy.ts';
import {
  clearManagedRuntimeFailure,
  recordManagedRuntimeFailure,
} from './managed-runtime-state.ts';
import {
  mergeLegRows,
  rosterRepresentationKey,
  rosterVisibility,
  visibleSessions,
  type RosterVisibility,
} from './roster-visibility.ts';
import {
  classifyManagedHost,
  defaultManagedHostEffects,
  ensureManagedHost,
  managedHostRestartLedger,
  managedHostStartupReport,
  managedHostStore,
  ManagedHostSupervisor,
  MANAGED_HOST_SUPERVISION_INTERVAL_MS,
  releaseManagedHost,
} from './managed-host.ts';
import { dshAdapterOptions } from '../installation/shipped-adapters.ts';
import {
  OMP_BRIDGE_OWNERSHIP_SPEC,
  PI_BRIDGE_OWNERSHIP_SPEC,
  recordAutoInstalledBridge,
  type BridgeOwnershipSpec,
} from '../installation/pi-bridge-ownership.ts';
import {
  mutationFingerprint,
  ProtocolJournal,
  type ProtocolJournalScope,
  type ProtocolTerminalResult,
} from '../sessions/protocol-journal.ts';
import {
  BROKER_UPDATE_CHECK_INTERVAL_MS,
  BrokerUpdateChecker,
  triggerBrokerUpdate,
} from '../updates/broker-update.ts';

export interface BrokerRuntime {
  server: Server<any>;
  closed: Promise<void>;
  shutdown(reason?: string): Promise<void>;
}

/**
 * Test hook (source runs only, never a packaged build): with `COSYNCING_TEST_EXIT_ON_STDIN_EOF=1` the
 * broker shuts down, as it does on SIGTERM, once its stdin pipe reaches end of file. The e2e harness
 * hands every broker it starts a pipe it never writes, so the broker ends with the test process that
 * started it however that process ends, SIGKILL included, instead of running on reparented to init
 * with its fake agents. Inert when stdin is not a pipe: a relaunched replacement (stdin `ignore`) and
 * every installed broker leave it unarmed.
 */
const EXIT_ON_STDIN_EOF_TEST = !BUILD_INFO.packaged && process.env.COSYNCING_TEST_EXIT_ON_STDIN_EOF === '1';
/** How long a shutdown begun by the stdin hook may take before the broker exits regardless. */
const STDIN_EOF_SHUTDOWN_BOUND_MS = 15_000;

function stdinIsPipe(): boolean {
  try {
    const stat = fstatSync(0);
    return stat.isFIFO() || stat.isSocket();
  } catch {
    return false;
  }
}

export function installBrokerSignalHandlers(runtime: Pick<BrokerRuntime, 'shutdown'>): () => void {
  let active = true;
  const remove = () => {
    if (!active) return;
    active = false;
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  };
  const handle = (signal: 'SIGINT' | 'SIGTERM' | 'stdin-eof') => {
    if (!active) return;
    remove();
    if (signal === 'stdin-eof') {
      // Nobody follows this with a SIGKILL: the process that would have is gone.
      setTimeout(() => process.exit(1), STDIN_EOF_SHUTDOWN_BOUND_MS).unref?.();
    }
    void runtime.shutdown(signal).then(
      () => process.exit(Number(process.exitCode ?? 0)),
      (error) => {
        console.error(`[${PRODUCT_IDENTITY.productName}] shutdown failed: ${String(error)}`);
        process.exit(1);
      },
    );
  };
  const onSigint = () => handle('SIGINT');
  const onSigterm = () => handle('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  if (EXIT_ON_STDIN_EOF_TEST && stdinIsPipe()) {
    const onEof = () => handle('stdin-eof');
    process.stdin.on('end', onEof);
    process.stdin.on('close', onEof);
    process.stdin.on('error', onEof);
    process.stdin.on('data', () => { /* the harness never writes; nothing to read */ });
    process.stdin.resume();
  }
  return remove;
}

/**
 * A command that resolves is normally an accepted app mutation. A few adapter actions also use a
 * successful CommandResult to report that there was nothing to change, though; those must not turn
 * an arrival-only command frame into durable private-divergence evidence. Rejected commands throw
 * before this helper is called. Keep this broker-side so the public CommandResult contract stays
 * additive and unchanged.
 */
export function isAcceptedMutationCommand(
  name: string,
  args: unknown,
  result: CommandResult | void,
): boolean {
  const runtimeResult = result as (CommandResult & { accepted?: unknown }) | undefined;
  if (runtimeResult?.accepted === false) return false;

  const normalizedName = name.trim().toLowerCase();
  if (normalizedName === 'goal' && !String(args ?? '').trim()) return false;

  const notice = typeof result?.notice === 'string' ? result.notice.trim() : '';
  if (!notice) return true;
  return !/^(?:no\s+(?:running\s+turn\s+to\s+stop|private\s+drive\s+turn\s+is\s+running)|nothing(?:\s+more)?\s+to\s+(?:undo|redo)|no\s+goal\s+is\s+set|add\s+an\s+objective\s+after\s+\/goal\s+set)\.?$/i.test(notice);
}

/** A session another AGENT spawned, stated over the protocol contract rather than per tool.
 *
 *  `SessionInfo.origin === 'subagent'` means the row's only writer is the parent session's run, so a
 *  user-initiated fork of it can only ever produce a second thread with the same defect. `'exec'` and
 *  `'vscode'` are automated/IDE LAUNCHES with no owning parent and stay forkable — this is deliberately
 *  narrower than "not human-initiated".
 *
 *  Advertisement, not enforcement: the roster row can be stale, absent, or served from a peer, so the
 *  owning adapter refuses the same fork independently. Both layers are required. */
export function isAgentOwnedSession(info: Pick<SessionInfo, 'origin'> | undefined | null): boolean {
  return info?.origin === 'subagent';
}

/** Typed anchors for the {@link isAgentOwnedSession} fork refusal, shared with the route tests. */
export const AGENT_OWNED_FORK_REFUSAL_CODE: BrokerErrorCode = 'SESSION_AGENT_OWNED';
export const AGENT_OWNED_FORK_REFUSAL =
  'This session was spawned by another agent session; fork its parent instead.';

function sameSessionIdentity(a: SessionInfo, b: SessionInfo): boolean {
  return a.tool === b.tool && (
    a.id === b.id ||
    (!!a.nativeId && !!b.nativeId && a.nativeId === b.nativeId)
  );
}

/** Overlay only explicit adapter/broker terminal-presence evidence onto the live connection view. */
export function overlayFreshTerminalPresence(info: SessionInfo, fresh: readonly SessionInfo[]): SessionInfo {
  const candidates = fresh
    .filter((candidate) => sameSessionIdentity(info, candidate))
    .map((candidate) => candidate.control?.terminalSync)
    .filter((sync): sync is NonNullable<SessionInfo['control']>['terminalSync'] => Boolean(sync && sync.presence !== undefined));
  if (!candidates.length) return info;

  const priority = (presence: NonNullable<SessionInfo['control']>['terminalSync']['presence']): number => {
    switch (presence) {
      case 'private': return 3;
      case 'shared': return 2;
      case 'unknown': return 1;
      case 'absent': return 0;
      default: return -1;
    }
  };
  const freshSync = candidates.reduce((best, candidate) =>
    priority(candidate.presence) > priority(best.presence) ? candidate : best,
  );
  const baseControl = info.control ?? fresh.find((candidate) => sameSessionIdentity(info, candidate))?.control;
  if (!baseControl) return info;
  return {
    ...info,
    control: {
      ...baseControl,
      terminalSync: {
        ...baseControl.terminalSync,
        ...freshSync,
      },
    },
  };
}

/** Start the broker daemon. Importing this module alone performs no runtime or filesystem mutation. */
export function startBrokerRuntime(): BrokerRuntime {
  // First, before any durable write below: an unqualified host is refused at START, not at import.
  assertSupportedBrokerHost();
let server: Server<any> | undefined;
let shuttingDown = false;
const LOG_PREFIX = `[${PRODUCT_IDENTITY.productName}]`;
const SERVICE_BOUNDARY = detectBrokerServiceBoundary();

const CONFIG_INSPECTION = inspectBrokerConfig();
const EFFECTIVE_CONFIGURATION = resolveBrokerConfiguration({ packaged: BUILD_INFO.packaged });

// ── Claude true sync: the two switches, and who is allowed to believe them ──
// On for the two hosts the socket is measured on, off everywhere else. A `false` in config.json
// still wins, and the platform rule is not decoration: on native Windows the listener would bind
// nothing, so the switch has to read as off there or the mod would be told to wait for an answer
// that cannot come. `startClaudeModSocket` keeps its own Windows return for the same reason, one
// floor lower. These three constants sit here, rather than beside the socket they belong to,
// because the ADAPTER is registered hundreds of lines earlier and has to be built knowing them: a
// Claude row that advertises a `live` attach the broker cannot serve is a button the app is told
// to draw and the user is left to press.
const CLAUDE_MOD_HOST_DEFAULT = process.platform === 'linux' || process.platform === 'darwin';
const CLAUDE_MOD_ENABLED =
  (EFFECTIVE_CONFIGURATION.config.features?.claudeTrueSyncMod ?? CLAUDE_MOD_HOST_DEFAULT) === true
  && process.env.COSYNCING_CLAUDE_MOD_OFF !== '1';
/** Whether a Claude row may claim the `live` attach mode at all. */
const CLAUDE_MOD_BRIDGE_ADVERTISED = CLAUDE_MOD_ENABLED && process.platform !== 'win32';
/** Mid-turn steering. The transcript row it leaves is rendered as a steering row, so the app can
 *  show what the user sent; the switch stays so it can be withdrawn without a rebuild. */
const CLAUDE_MOD_STEERING = process.env.COSYNCING_CLAUDE_STEER !== '0';

/**
 * cosyncing's own kill switch, read again within the last second rather than once at startup.
 *
 * The spec's rule is that the switch reaches a holding terminal on the next poll, which a snapshot
 * taken before the broker had a config file cannot honour. The config lives in a small JSON file,
 * so the read is cached for a second: fresh enough that a flip lands well inside one 20 s poll, and
 * cheap enough that a poll from each of a dozen terminals is not a dozen file reads.
 *
 * An unreadable, malformed or invalid config answers `true`, which means "do not hold"; the rule is
 * `claudeTrueSyncKillSwitchFrom`'s. A missing one reads as the defaults.
 */
let killSwitchReading: { at: number; on: boolean } | undefined;
function claudeTrueSyncKillSwitch(): boolean {
  const now = Date.now();
  if (killSwitchReading && now - killSwitchReading.at < 1_000) return killSwitchReading.on;
  let on = true;
  try {
    on = claudeTrueSyncKillSwitchFrom(inspectBrokerConfig(setupStateHome()), CLAUDE_MOD_HOST_DEFAULT);
  } catch {
    on = true;
  }
  killSwitchReading = { at: now, on };
  return on;
}
const PORT = EFFECTIVE_CONFIGURATION.config.broker.port;
const LISTEN_HOST = BROKER_LISTEN_HOST;
if (EFFECTIVE_CONFIGURATION.config.broker.host !== LISTEN_HOST) throw new Error('broker-listener-host-invariant');
const MACHINE = EFFECTIVE_CONFIGURATION.config.broker.machineLabel;
const BROKER_URL = EFFECTIVE_CONFIGURATION.config.broker.internalUrl;
const HTTP_WORKSPACE_BROWSING_ENABLED =
  EFFECTIVE_CONFIGURATION.config.features?.httpWorkspaceBrowsing === true
  || (!BUILD_INFO.packaged && /^(1|true|yes|on)$/i.test(
    process.env.COSYNCING_FS_REMOTE_ENABLED?.trim() || '',
  ));
/** The user's account can read these files anyway. Only the broker's own folder stays closed. */
const FILE_REACH: FileReach | undefined =
  EFFECTIVE_CONFIGURATION.config.features?.httpFilesOutsideWorkspace === false
    ? undefined : { stateHome: setupStateHome() };
// Test hook (source runs only): a short confirmation lifetime makes nonce expiry observable without a 60 s wait.
const R2_NONCE_TTL_TEST_MS = BUILD_INFO.packaged ? 0 : Math.max(0, envNumber('COSYNCING_TEST_R2_NONCE_TTL_MS', 0));
// Test hook (source runs only): replaces the attach-time picker retry ladder (3/8/15/30 s), comma-separated ms.
const SESSION_OPTIONS_TEST_DELAYS_MS: number[] | undefined = (() => {
  const raw = BUILD_INFO.packaged ? '' : process.env.COSYNCING_TEST_SESSION_OPTIONS_RETRY_MS?.trim() ?? '';
  const delays = raw ? raw.split(',').map(Number) : [];
  return delays.length > 0 && delays.every((delay) => Number.isFinite(delay) && delay >= 0) ? delays : undefined;
})();
const HTTP_R2_ENABLED_ACTIONS = new Set([
  ...(EFFECTIVE_CONFIGURATION.config.features?.httpTranscriptExport === true
    ? ['transcriptExport']
    : []),
  ...(!BUILD_INFO.packaged ? r2EnabledActions() : []),
]);
// Where a running transcript export keeps its native, unredacted output: this broker's own state home.
const TRANSCRIPT_EXPORT_WORK_ROOT = transcriptExportWorkRoot(setupStateHome());
// Test hook (source runs only): pins the artifact store's export generation, so a suite can seed an export
// this very process owns and watch what removes it. Never set otherwise: each process needs a fresh one.
const ARTIFACT_EXPORT_GENERATION_TEST = BUILD_INFO.packaged
  ? undefined
  : process.env.COSYNCING_TEST_ARTIFACT_EXPORT_GENERATION?.trim() || undefined;
// Broker-instance v2 is the one-way rollback fence. Revision-16 startup rejects it, while the
// already-running revision-16 updater can still health-check this candidate. Cross the fence before
// any legacy credential, delayed action, or wake destination can be migrated.
const BROKER_INSTANCE = loadOrCreateBrokerInstance();
const ARTIFACT_BROKER_SOURCE = `broker-instance:${BROKER_INSTANCE.instanceId}`;
const LEGACY_ARTIFACT_BROKER_SOURCES = CONFIG_INSPECTION.status === 'ok'
  ? [
      ...(BROKER_INSTANCE.legacyArtifactBrokerSources ?? []),
      CONFIG_INSPECTION.previousAdvertisedUrl,
      CONFIG_INSPECTION.previousInternalUrl,
    ]
    .filter((value): value is string => !!value)
  : [...(BROKER_INSTANCE.legacyArtifactBrokerSources ?? [])];
const RUNTIME_CREDENTIALS = resolveRuntimeCredentials({
  packaged: BUILD_INFO.packaged,
  internalUrl: BROKER_URL,
});
const TOKEN = RUNTIME_CREDENTIALS.brokerToken;
const PI_INTEGRATION_TOKEN = RUNTIME_CREDENTIALS.piIntegrationToken;
const OMP_INTEGRATION_TOKEN = RUNTIME_CREDENTIALS.ompIntegrationToken;
const MACHINE_PEER_CONFIG = readMachinePeerConfig();
// Flutter web build, served same-origin under /cosy/. From the monorepo root, build it with
// `bun run scripts/client/run-client-command.ts flutter build web --release --base-href /cosy/`.
// Override with COSYNCING_WEB_DIR to point elsewhere; the apps/client build may simply be absent.
// Packaged builds instead resolve a
// versioned directory beside the running executable; they never probe a repository-relative path.
/**
 * This broker process's own artifact and runtime.
 *
 * Resolved once at module load, because the web sidecar sits beside the APPLICATION and a restart must
 * re-enter the application — neither of which is `process.execPath` outside the compiled native build.
 */
const APPLICATION_IDENTITY = currentApplicationIdentity(
  BUILD_INFO.distribution,
  `${import.meta.dir}/main.ts`,
);
const COSYNCING_WEB_DIR = resolveFlutterWebRoot({
  override: EFFECTIVE_CONFIGURATION.config.paths?.flutterWebRoot,
  packaged: BUILD_INFO.packaged,
  executablePath: APPLICATION_IDENTITY.applicationPath,
  version: BUILD_INFO.version,
  sourceRoot: `${import.meta.dir}/../../../../apps/client/build/web`,
});
const CLAUDE_HOOKS_DEV_ENABLED = !BUILD_INFO.packaged && process.env.COSYNCING_DEV_MODE === '1';
// Cross-origin isolation for the /cosy/ mount. When on, every /cosy/ response carries COOP+COEP (+CORP), which
// makes the browser grant `SharedArrayBuffer` — the prerequisite for Flutter's faster multithreaded (skwasm)
// web renderer. OFF by default because COEP `require-corp` blocks any cross-origin subresource that doesn't
// opt in via CORP/CORS — notably a CDN-hosted CanvasKit (the default `flutter build web`). Only enable it with
// a self-contained build: `flutter build web --base-href /cosy/ --no-web-resources-cdn`. Toggle: COSYNCING_WEB_COI=1.
const WEB_COI = /^(1|true|yes|on)$/i.test(process.env.COSYNCING_WEB_COI?.trim() || '');
type AuthenticatedPrincipal =
  | { kind: 'owner'; credentialId: string }
  | { kind: 'peer'; peerId: string; authGeneration: number; roles: ReadonlySet<PeerRole> }
  | { kind: 'integration'; integration: 'pi' | 'omp' };

const SOURCE_DEVELOPMENT_CREDENTIAL_ID = 'source-development-loopback';

function authenticatedPrincipal(req: Request, path: string): AuthenticatedPrincipal | undefined {
  if (!TOKEN) return { kind: 'owner', credentialId: SOURCE_DEVELOPMENT_CREDENTIAL_ID };
  const sharedToken = req.headers.get(PRODUCT_IDENTITY.tokenHeader)?.trim() || '';
  if (safeCredentialEqual(TOKEN, sharedToken)) {
    return { kind: 'owner', credentialId: tokenHash(sharedToken) };
  }
  const peerToken = req.headers.get('x-cosyncing-peer-token')?.trim() || '';
  const peer = peerToken ? transportPairings.authenticatePeerToken(peerToken) : undefined;
  if (peer) {
    return {
      kind: 'peer',
      peerId: peer.peerId,
      authGeneration: peer.authGeneration,
      roles: peer.roles,
    };
  }
  // Each bridge route family authenticates ONLY against its own scoped integration credential:
  // the pi token never authorizes /omp/bridge/ and the omp token never authorizes /pi/bridge/.
  const integrationToken = req.headers.get('x-cosyncing-integration-token')?.trim() || '';
  if (path.startsWith('/pi/bridge/')) {
    if (!PI_INTEGRATION_TOKEN) return undefined;
    return safeCredentialEqual(PI_INTEGRATION_TOKEN, integrationToken)
      ? { kind: 'integration', integration: 'pi' }
      : undefined;
  }
  if (path.startsWith('/omp/bridge/')) {
    if (!OMP_INTEGRATION_TOKEN) return undefined;
    return safeCredentialEqual(OMP_INTEGRATION_TOKEN, integrationToken)
      ? { kind: 'integration', integration: 'omp' }
      : undefined;
  }
  return undefined;
}

function credentialAuthenticated(principal: AuthenticatedPrincipal | undefined): boolean {
  return principal?.kind === 'peer'
    || (principal?.kind === 'owner' && principal.credentialId !== SOURCE_DEVELOPMENT_CREDENTIAL_ID);
}

function artifactAuthorization(principal: AuthenticatedPrincipal): ArtifactAuthorizationScope {
  if (principal.kind === 'peer') {
    return {
      principalId: `peer:${principal.peerId}`,
      authGeneration: principal.authGeneration,
    };
  }
  if (principal.kind === 'owner') {
    return { principalId: `owner:${principal.credentialId}`, authGeneration: 0 };
  }
  return { principalId: `integration:${principal.integration}`, authGeneration: 0 };
}

function wakeRegistrationOwner(principal: AuthenticatedPrincipal): WakeRegistrationOwner | undefined {
  if (principal.kind === 'owner') return { kind: 'owner' };
  if (principal.kind === 'peer') {
    return {
      kind: 'peer',
      peerId: principal.peerId,
      authGeneration: principal.authGeneration,
    };
  }
  return undefined;
}

function wsTicketPrincipal(principal: AuthenticatedPrincipal): WsAuthTicketPrincipal | undefined {
  if (principal.kind === 'integration') return undefined;
  return principal.kind === 'owner'
    ? { kind: 'owner', credentialId: principal.credentialId }
    : {
      kind: 'peer',
      peerId: principal.peerId,
      authGeneration: principal.authGeneration,
      roles: [...principal.roles],
    };
}

function principalFromWsTicket(principal: WsAuthTicketPrincipal): AuthenticatedPrincipal {
  return principal.kind === 'owner'
    ? principal
    : {
      kind: 'peer',
      peerId: principal.peerId,
      authGeneration: principal.authGeneration,
      roles: new Set(principal.roles.filter((role): role is PeerRole =>
        role === 'observe' || role === 'drive' || role === 'files' || role === 'admin')),
    };
}

function peerRoleDenied(principal: AuthenticatedPrincipal, role: PeerRole): Response | undefined {
  if (!peerLacksRole(principal, role)) return undefined;
  return json({ ok: false, error: `${role} role required` }, 403);
}

function peerLacksRole(principal: AuthenticatedPrincipal, role: PeerRole): boolean {
  return principal.kind === 'peer' && !principal.roles.has(role);
}

function requestAuthorizationDenied(
  principal: AuthenticatedPrincipal,
  path: string,
  method: string,
): Response | undefined {
  const decision = authorizeBrokerRoute(principal, path, method);
  return decision.allowed
    ? undefined
    : json({ ok: false, error: decision.error }, decision.status);
}

/**
 * The caller, as the update surface reads it.
 *
 * An owner credential arriving over HTTP is still a network caller: it may drive this server, and
 * it may not name the desktop app installed on the machine behind it. That half belongs to this
 * machine's own updater, which asks locally. A socket address is not evidence of locality here --
 * WSL port forwarding and reverse proxies both make a remote caller look local.
 */
function updateManagementCaller(principal: AuthenticatedPrincipal | undefined): UpdateManagementCaller | undefined {
  if (!principal || principal.kind === 'integration') return undefined;
  if (principal.kind === 'owner') return { kind: 'remote-owner', id: 'owner' };
  return { kind: 'remote-peer', id: principal.peerId, authGeneration: principal.authGeneration };
}

/** Typed failure in, honest status and code out. The code is the contract; the status is a shortcut. */
function updateManagementResponse<T>(
  result: UpdateManagementResult<T>,
  wrap: (value: T) => Record<string, unknown>,
): Response {
  if (!result.ok) {
    return json({
      ok: false,
      code: result.code,
      error: result.detail,
      ...(result.jobId === undefined ? {} : { jobId: result.jobId }),
    }, updateManagementStatus(result.code));
  }
  return json({ ok: true, ...wrap(result.value) });
}

/** Stable durable-journal namespace.
 *
 * Keep this exactly credential-scoped for compatibility with revision-6
 * journal records. Upload authority adds a separate client-source scope below;
 * changing this value would make an ACK-lost outbox replay dispatch twice
 * across an upgrade.
 */
function requestCredentialIdentity(
  req: Request,
  _url: URL,
  principal = authenticatedPrincipal(req, _url.pathname),
): string {
  if (principal?.kind === 'peer') {
    const peerToken = req.headers.get('x-cosyncing-peer-token')?.trim() || '';
    return peerToken ? `peer-token:${tokenHash(peerToken)}` : `peer:${principal.peerId}`;
  }
  if (principal?.kind === 'owner' && principal.credentialId === SOURCE_DEVELOPMENT_CREDENTIAL_ID) {
    return 'loopback-local';
  }
  const sharedToken = req.headers.get(PRODUCT_IDENTITY.tokenHeader)?.trim() || '';
  return principal?.kind === 'owner' && safeCredentialEqual(TOKEN, sharedToken)
    ? `shared:${principal.credentialId}`
    : 'loopback-local';
}

/** Credential plus exact client-profile incarnation for staged uploads. */
function requestUploadIdentity(
  req: Request,
  url: URL,
  principal = authenticatedPrincipal(req, url.pathname),
): string {
  const profileId = req.headers.get('x-cosyncing-client-profile')?.trim() || '';
  const incarnation = req.headers.get('x-cosyncing-client-incarnation')?.trim() || '';
  return scopedUploadIdentity(
    requestCredentialIdentity(req, url, principal),
    profileId || undefined,
    incarnation || undefined,
  );
}
function readMachinePeerConfig(): { peers: MachinePeerConfig[]; error?: string } {
  try {
    return { peers: parseMachinePeers() };
  } catch (err) {
    console.warn(`${LOG_PREFIX} ignoring invalid COSYNCING_MACHINE_PEERS: ${err instanceof Error ? err.message : String(err)}`);
    return { peers: [], error: err instanceof Error ? err.message : String(err) };
  }
}
const tokdash = new TokdashReader(createSetupDiagnosisContext());
if (tokdash.endpoint.rejected) {
  // A refused override may contain credentials. Only log the reason and the safe endpoint.
  console.warn(`${LOG_PREFIX} ignoring COSYNCING_TOKDASH_URL (value withheld): `
    + `${tokdashRejectionReason(tokdash.endpoint.rejected)}; using ${tokdash.endpoint.baseUrl}`);
}
const TOKDASH_USAGE_PATHS = [
  '/api/usage/summary',
  '/api/usage/today',
  '/api/usage',
  '/usage/summary',
  '/usage/today',
  '/usage',
];
/** Env number with a default that survives blank/garbage values (never NaN-poisons a limit). */
function envNumber(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}
// Newest-messages cap on a single history frame (0 disables). A 16k-message replay is unrenderable
// on the client (the Chrome-tab-crash bug); the cursor still covers the full prefix so reattaches
// stay incremental. See capHistoryDelta.
const HISTORY_MAX_MESSAGES = envNumber('COSYNCING_HISTORY_MAX_MESSAGES', 500);
// Decoded-byte bound on the same frame, measured with the client's estimator (0 disables). It is
// the frame's share of the client's one bounded window, so an attach never delivers rows the
// client would have to drop without a boundary. See HISTORY_FRAME_MAX_DECODED_BYTES.
const HISTORY_MAX_DECODED_BYTES = envNumber(
  'COSYNCING_HISTORY_MAX_DECODED_BYTES',
  HISTORY_FRAME_MAX_DECODED_BYTES,
);
const FS_READ_CAP_BYTES = envNumber('COSYNCING_FS_READ_MAX_BYTES', DEFAULT_FS_READ_CAP_BYTES);
const UPLOAD_MAX_BYTES = envNumber('COSYNCING_UPLOAD_MAX_BYTES', 64 * 1024 * 1024);
const FS_DOWNLOAD_MAX_BYTES = envNumber('COSYNCING_FS_DOWNLOAD_MAX_BYTES', UPLOAD_MAX_BYTES);
const UPLOAD_CHUNK_MAX_BYTES = envNumber('COSYNCING_UPLOAD_CHUNK_MAX_BYTES', UPLOAD_MAX_BYTES);
// How long one roster discovery result may be reused. Full discovery reads every session file of
// every agent (measured ~30-40s of mostly-synchronous I/O on a real machine) while the app polls
// /api/sessions every 6s per tab — without this cache, polls pile up and starve the event loop.
const ROSTER_REFRESH_MS = Math.max(1, envNumber('COSYNCING_ROSTER_REFRESH_MS', 15_000));
// Matches the feed cadence so reads between two refreshes reuse the last one, but never grows with
// a longer cadence: past the TTL, rows are served stale only up to ROSTER_STALE_SERVE_MAX_MS.
const ROSTER_TTL_MS = envNumber('COSYNCING_ROSTER_TTL_MS', Math.min(ROSTER_REFRESH_MS, 15_000));
const ROSTER_RECENT_WINDOW_MS = 7 * 86_400_000;
// Past the TTL the previous rows are served while a fresh sweep runs, but only this far past it.
// The bound is what separates "revalidating" from "the sweep has been failing for an hour and every
// caller is being handed rows from before it started failing, with nothing said". Set well clear of
// a healthy sweep (seconds) so it can only trip when discovery is actually broken, at which point
// callers wait on the real sweep and get its error instead of a comfortable lie.
const ROSTER_STALE_SERVE_MAX_MS = envNumber('COSYNCING_ROSTER_STALE_SERVE_MAX_MS', 60_000);
/**
 * How long a caller with NO snapshot for its window waits for the whole sweep
 * before being answered with the legs that have landed.
 *
 * Sized above a healthy full sweep and far below the measured bad ones, so an
 * ordinary request still gets a complete roster and only a degraded one is
 * answered early.
 *
 * The partial answer is NOT corrected by the sweep's own cache write, which was
 * the original claim here and was wrong. A client polls `/api/sessions` with an
 * ETag and is answered 304 for as long as the roster revision is unchanged, and
 * filling the cache changes no revision. The correction is the explicit
 * reconcile `discoverAllCached` attaches to a partial answer; see it for what
 * kept a client partial for five minutes without it.
 */
const ROSTER_COLD_PARTIAL_MS = envNumber('COSYNCING_ROSTER_COLD_PARTIAL_MS', 2_500);
// The client wait is bounded separately above. This is the lifetime of the
// discovery work itself: one sweep may not keep consuming the broker after its
// early answer, nor may unbudgeted local legs make it immortal. External hosts
// retain their 15s per-leg ceiling, while a host reached late in the sweep gets
// only the aggregate time still remaining.
//
// Twenty seconds was below healthy installed all-time work after production
// discovery became serial: the measured twelve-adapter sweep needs roughly
// 28-38s over 4,800 rows, so its trailing adapters were abandoned on every
// pass. Forty-five seconds admits that measured workload with headroom without
// weakening the 15s ceiling that identifies one wedged external host. Ordinary
// callers still take the 2.5s cold partial or cached answer above; this longer
// lifetime applies to the detached reconciliation work and explicit refreshes.
const ROSTER_SWEEP_BUDGET_MS = Math.max(
  1,
  envNumber('COSYNCING_ROSTER_SWEEP_BUDGET_MS', 45_000),
);
const ROSTER_SAFETY_RECONCILE_MS = envNumber('COSYNCING_ROSTER_SAFETY_RECONCILE_MS', 5 * 60_000);
const TRANSPORT_MAX_BYTES = Number(process.env.COSYNCING_TRANSPORT_MAX_BYTES ?? 1024 * 1024);
const TRANSPORT_MAILBOX_MAX = Math.max(1, Number(process.env.COSYNCING_TRANSPORT_MAILBOX_MAX ?? 200) || 200);
const TRANSPORT_MAILBOX_TTL_MS = Math.max(1, Number(process.env.COSYNCING_TRANSPORT_TTL_MS ?? 10 * 60 * 1000) || 10 * 60 * 1000);
const TRANSPORT_MAILBOX_COUNT_MAX = Math.max(1, envNumber('COSYNCING_TRANSPORT_MAILBOX_COUNT_MAX', 256));
const TRANSPORT_ENVELOPE_COUNT_MAX = Math.max(1, envNumber('COSYNCING_TRANSPORT_ENVELOPE_COUNT_MAX', 4096));
const TRANSPORT_MAILBOX_BYTES_MAX = Math.max(1, envNumber('COSYNCING_TRANSPORT_MAILBOX_BYTES_MAX', 64 * 1024 * 1024));
const TRANSPORT_PRINCIPAL_ENVELOPE_MAX = Math.max(1, envNumber('COSYNCING_TRANSPORT_PRINCIPAL_ENVELOPE_MAX', 1000));
const TRANSPORT_PRINCIPAL_BYTES_MAX = Math.max(1, envNumber('COSYNCING_TRANSPORT_PRINCIPAL_BYTES_MAX', 16 * 1024 * 1024));
const TRANSPORT_PAIRING_TTL_MS = Math.max(1, Number(process.env.COSYNCING_TRANSPORT_PAIRING_TTL_MS ?? 5 * 60 * 1000) || 5 * 60 * 1000);
const WS_TICKET_JSON_MAX_BYTES = 64 * 1024;
const ORDINARY_JSON_MAX_BYTES = 1024 * 1024;
const piBridgePayloads = new PiBridgePayloads();

interface StoredTransportEnvelope {
  id: string;
  channel: string;
  bytes: Uint8Array;
  expiresAt: number;
  mailboxTokenHash: string;
  queuedBy: string;
  from?: string;
  to?: string;
  headers?: Record<string, string>;
}

const transportMailboxes = new Map<string, StoredTransportEnvelope[]>();
const transportControlReplayCaches = new Map<string, MemoryReplayCache>();

// Adapter protocol handshakes read the public identity from core and receive this stamped broker version
// without reversing the dependency direction (adapters never import broker modules).
process.env.COSYNCING_BROKER_BUILD_VERSION = BUILD_INFO.version;

// FU-3 (D14): apply persisted per-agent sync enablement to the environment BEFORE adapters construct.
// CodexAdapter reads COSYNCING_CODEX_SYNC_SERVER at construction (codexCapabilities()), so a broker
// launched after onboarding picks up Codex sync with NO restart. An explicit env value (e.g. set by a
// relaunch, or by the operator) always wins over the persisted default.
{
  const persisted = readSetupState().agents;
  // Share the adapter's platform and env precedence, then canonicalize for the
  // broker's `=== '1'` reads. A persisted setup default cannot enable Windows sync.
  const enabled = codexLiveSyncEnabled(persisted?.codex);
  process.env.COSYNCING_CODEX_SYNC_SERVER = enabled ? '1' : '0';
}

const sessionMetadata = new SessionMetadataStore();
const sessionVisibility = new SessionVisibilityStore(setupStateHome());
const pins = new SessionPinStore(setupStateHome(), sessionVisibility);
// Test hook (source runs only): a short external-host discovery budget makes abandonment observable in about a second.
const registry = new AgentRegistry(
  BUILD_INFO.packaged ? {} : { discoveryBudgetCapMs: envNumber('COSYNCING_TEST_DISCOVERY_BUDGET_MS', 0) || undefined },
);
// This gate is shared by adapter readiness and the broker-owned bridge route. Without the broker
// check, a blocked disk/RPC adapter could still adopt an omp bridge for a file Pi also discovers.
const ompPathCollision = inspectOmpPathCollision(process.env);
// A bridge the engine auto-installs gets the receipt setup would have written, so the next update can
// refresh it instead of finding a file nobody can prove they wrote. Only an installed (packaged) broker
// writes the installation ledger; a source run against the same state home must not.
const recordBridgeInstall = (spec: BridgeOwnershipSpec, inspect: () => PiBridgeAssetInspection) =>
  (installed: { path: string; sha256: string }): void => {
    if (!BUILD_INFO.packaged) return;
    const outcome = recordAutoInstalledBridge({ spec, home: setupStateHome(), ...installed, inspect });
    if (outcome !== 'recorded') console.warn(`${LOG_PREFIX} ${spec.resourceId} auto-installed without a receipt: ${outcome}`);
  };
registry.register(new OpenCodeAdapter({
  waitForManagedCreateReadiness: waitForManagedOpencodeCreateReadiness,
  resolveStoredCurrentModel: (info) => sessionMetadata.currentModelHint(info),
}));
registry.register(new PiAdapter({
  brokerUrl: BROKER_URL,
  bridgeUsesIntegrationFile: RUNTIME_CREDENTIALS.piIntegrationSource === 'file',
  onBridgeInstalled: recordBridgeInstall(PI_BRIDGE_OWNERSHIP_SPEC, () => inspectPiBridgeAsset()),
}));
// omp (oh-my-pi) — the shared Pi engine bound to the omp dialect: own binary, own sessions root,
// own bridge route family and scoped integration credential, no RPC fork/clone. Registered
// UNCONDITIONALLY, like Kimi below: the roster route filters per client against the adapter's
// declared minimumClientRevision, so pre-omp clients are simply never shown the row.
registry.register(new OmpAdapter({
  brokerUrl: BROKER_URL,
  bridgeUsesIntegrationFile: RUNTIME_CREDENTIALS.ompIntegrationSource === 'file',
  onBridgeInstalled: recordBridgeInstall(OMP_BRIDGE_OWNERSHIP_SPEC, () => inspectOmpBridgeAsset()),
}));
// Reasonix — file-backed Observe plus an explicit Resume that loads the same
// native session through one broker-owned ACP stdio child. There is no daemon
// or managed host. Registration is unconditional: `acp-stdio`, Observe, and
// Resume predate the client decode tolerances, so this adapter needs no roster
// revision floor and unavailable installations remain visible to doctor.
registry.register(new ReasonixAdapter());
// Grok Build — bounded local-store Observe plus floor-gated Create/Resume
// through one authenticated broker-owned ACP stdio child. Durable app-created
// provenance is the restart boundary; builds below the floor remain
// Observe-only, while newer unmeasured ones drive.
registry.register(new GrokAdapter({
  resolveStoredDriveState: (info) => sessionMetadata.wasAppCreatedSession(info)
    ? {
        ...(sessionMetadata.currentModelHint(info)
          ? { currentModel: sessionMetadata.currentModelHint(info) }
          : {}),
        ...(sessionMetadata.currentModeHint(info)
          ? { currentMode: sessionMetadata.currentModeHint(info) }
          : {}),
        ...(sessionMetadata.appHistoryBoundary(info)
          ? { historyBoundary: sessionMetadata.appHistoryBoundary(info) }
          : {}),
        ...(sessionMetadata.appTerminalSummaries(info).length > 0
          ? { terminalSummaries: sessionMetadata.appTerminalSummaries(info) }
          : {}),
      }
    : undefined,
  revokeStoredDriveEligibility: (info) => {
    safeRecordMetadata('mutate', () => sessionMetadata.revokeAppCreatedSession(info));
  },
  recordStoredDriveBoundary: (info) => {
    safeRecordMetadata('mutate', () => sessionMetadata.recordAppHistoryBoundary(info));
  },
  recordCreateTitleAlias: (info, title) => {
    safeRecordMetadata('mutate', () => {
      sessionMetadata.renameSession(info.tool, info.id, title);
      return true;
    });
  },
  recordAppForkedSession: (info) => {
    safeRecordMetadata('create', () => {
      sessionMetadata.recordAppCreatedSession(info);
      return true;
    });
  },
}));
// Cline — default-profile parent/subagent Observe plus Create/Resume through
// the isolated broker-owned Hub/profile.
registry.register(new ClineAdapter({
  resolveStoredDriveState: (info) => sessionMetadata.wasAppCreatedSession(info)
    ? {
        ...(sessionMetadata.currentModelHint(info)
          ? { currentModel: sessionMetadata.currentModelHint(info) }
          : {}),
        ...(sessionMetadata.currentModeHint(info)
          ? { currentMode: sessionMetadata.currentModeHint(info) }
          : {}),
        ...(sessionMetadata.appHistoryBoundary(info)
          ? { historyBoundary: sessionMetadata.appHistoryBoundary(info) }
          : {}),
        ...(sessionMetadata.appPromptCorrelations(info).length > 0
          ? { promptCorrelations: sessionMetadata.appPromptCorrelations(info) }
          : {}),
        ...(sessionMetadata.appTerminalSummaries(info).length > 0
          ? { terminalSummaries: sessionMetadata.appTerminalSummaries(info) }
          : {}),
      }
    : undefined,
  revokeStoredDriveEligibility: (info) => {
    safeRecordMetadata('mutate', () => sessionMetadata.revokeAppCreatedSession(info));
  },
  recordStoredDriveBoundary: (info) => {
    safeRecordMetadata('mutate', () => sessionMetadata.recordAppHistoryBoundary(info));
  },
  recordStoredPromptCorrelation: (info) => {
    safeRecordMetadata('mutate', () => sessionMetadata.recordAppPromptCorrelation(info));
  },
  isManagedHostOwned: async (identityKey) => {
    const port = clineManagedHubPort(process.env);
    const record = managedHostOwners.read('cline');
    if (record === null || record.evidence.port !== port) return false;
    const listener = managedHostEffects.listenerAsync
      ? await managedHostEffects.listenerAsync(port)
      : managedHostEffects.listener(port);
    return listener.state === 'identified'
      && listener.pid === record.pid
      && classifyManagedHost(
        record,
        managedHostEffects.liveProcess(listener.pid, { fresh: true }),
        identityKey,
      ) === 'owned';
  },
  onUnsafeManagedAuthority: async (reason) => {
    const backend = registry.get('cline');
    if (!backend) throw new Error('Cline adapter is no longer registered.');
    const outcome = await releaseManagedHost(backend, managedHostEffects, managedHostOwners);
    if (outcome.action !== 'stopped' && outcome.action !== 'already-gone') {
      throw new Error(`managed Cline Hub was preserved (${outcome.action})`);
    }
    console.warn(`${LOG_PREFIX} stopped the managed Cline Hub after an unconfirmed native authority transition: ${reason}`);
  },
}));
// Test hook (source/dev only, never a packaged build): own the managed `kilo serve` on another loopback
// port than 4097, so a fixture never meets a real Kilo.
const KILO_MANAGED_PORT_TEST = BUILD_INFO.packaged ? NaN : Number(process.env.COSYNCING_TEST_KILO_SERVE_PORT);
const kiloManagedPort = Number.isSafeInteger(KILO_MANAGED_PORT_TEST) && KILO_MANAGED_PORT_TEST > 1023 && KILO_MANAGED_PORT_TEST < 65536
  ? KILO_MANAGED_PORT_TEST : 4097;
registry.register(new KiloAdapter({
  managedPort: kiloManagedPort,
  resolveStoredCurrentModel: (info) => sessionMetadata.currentModelHint(info),
  resolveStoredDriveState: (info) => sessionMetadata.wasAppCreatedSession(info)
    ? {
        ...(sessionMetadata.currentModelHint(info)
          ? { currentModel: sessionMetadata.currentModelHint(info) }
          : {}),
        ...(sessionMetadata.appHistoryBoundary(info)
          ? { historyBoundary: sessionMetadata.appHistoryBoundary(info) }
          : {}),
      }
    : undefined,
  revokeStoredDriveEligibility: (info) => {
    safeRecordMetadata('mutate', () => sessionMetadata.revokeAppCreatedSession(info));
  },
  recordStoredDriveBoundary: (info) => {
    safeRecordMetadata('mutate', () => sessionMetadata.recordAppHistoryBoundary(info));
  },
  recordAppForkedSession: (info) => {
    safeRecordMetadata('create', () => {
      sessionMetadata.recordAppCreatedSession(info);
      return true;
    });
  },
  isManagedHostOwned: async (identityKey) => {
    const record = managedHostOwners.read('kilo');
    if (record === null || record.evidence.port !== kiloManagedPort) return false;
    const listener = managedHostEffects.listenerAsync
      ? await managedHostEffects.listenerAsync(kiloManagedPort)
      : managedHostEffects.listener(kiloManagedPort);
    return listener.state === 'identified'
      && listener.pid === record.pid
      && classifyManagedHost(
        record,
        managedHostEffects.liveProcess(listener.pid, { fresh: true }),
        identityKey,
      ) === 'owned';
  },
  recordNativeCurrentModel: (info) => {
    safeRecordMetadata('mutate', () => sessionMetadata.recordCurrentModelHint(info));
  },
}));
// Exact-session file delivery for the agents with no delivery tool of their own: Claude Drive,
// mod-synced Claude terminals, and Codex threads this broker configures. One dispatcher, one timer
// while any capability is active; a file reaches only the Hub wrapper that publishes the very
// connection its capability was issued to. A terminal's capability belongs to its mod registration,
// and its files go to the seat the app has open on that session, waiting unread while none is.
const sessionOutbox = new SessionOutboxDispatcher({
  journalPath: join(setupStateHome(), 'session-outbox.json'),
  deliver: (owner, file) => {
    const target = claudeModService.sessionOutboxTarget(owner);
    return target === null ? Promise.resolve('unowned' as const) : hub.deliverSessionOutboxFile(target ?? owner, file);
  },
  ready: (owner) => claudeModService.sessionOutboxTarget(owner) !== null,
});
registry.register(new CodexAdapter({
  sessionOutbox,
  namingNow: () => attentionClock.now(),
  resolveProvisionalName: (info) => sessionMetadata.provisionalName(info),
  recordNativeName: (info, value, origin) => sessionMetadata.recordNativeName(info, value, origin),
  resolveStoredCurrentModel: (info) => sessionMetadata.currentModelHint(info),
  reportManagedStart: (failure) => {
    try {
      if (failure) {
        recordManagedRuntimeFailure({ agent: 'codex', ...failure });
      } else {
        clearManagedRuntimeFailure('codex');
      }
    } catch {
      /* a diagnostic journal failure cannot disable Codex discovery */
    }
  },
  reportDaemonOwnership: (evidence) => {
    // Persist whether cosyncing started the app-server daemon so uninstall can stop only what it owns.
    // A null decision (pre-existing/unknown daemon) records nothing, preserving any earlier sticky ownership.
    try {
      if (evidence) {
        setCodexDaemonOwnership({
          startedByBroker: evidence.startedByBroker,
          recordedAt: new Date().toISOString(),
          ...(evidence.socket ? { socket: evidence.socket } : {}),
        });
      }
    } catch {
      /* a durable ownership-evidence write failure cannot disable Codex discovery */
    }
  },
  // Test hook (source runs only): a long Resume-owner stop wait lets a suite hold a terminal handoff open.
  ...(BUILD_INFO.packaged ? {} : { resumeProcessStopTimeoutMs: envNumber('COSYNCING_TEST_CODEX_RESUME_STOP_MS', 0) || undefined }),
})); // Codex — observe (rollout-JSONL tail); resume is a later increment
registry.register(new ClaudeAdapter({
  sessionOutbox,
  // The mod registry, read per row. The adapter never opens the socket and never caches the
  // answer; it asks while it builds a row, which is the only way a roster row can say `live`
  // about a terminal that is still reporting and `observe` about one that stopped.
  //
  // Passed ONLY when a socket can actually be served. The adapter builds its advertised
  // capabilities from nothing but the presence of this object, so handing it a bridge on native
  // Windows, or with the feature switched off, advertised a `live` attach that no broker would
  // ever answer -- the row read `live`, the app drew for `live`, and the attach came back Observe.
  modBridge: CLAUDE_MOD_BRIDGE_ADVERTISED ? {
    // Read per request: the adapter is built before the socket is bound, and a bind that failed
    // must not leave a `live` attach advertised that no terminal can reach.
    serving: () => claudeModService.listening,
    status: (sessionId) => {
      const status = claudeModService.status(sessionId);
      return {
        present: status.present,
        live: status.state === 'live',
        reasons: status.reasons,
        ...(claudeModService.registrationFor(sessionId)?.cwd
          ? { cwd: claudeModService.registrationFor(sessionId)!.cwd }
          : {}),
      };
    },
    // A live Claude row's writes go to the mod's queue for that session. The queue validates the
    // command and refuses a row that has gone, so the adapter reports the refusal rather than
    // pretending the terminal received it.
    send: (sessionId, command) => {
      const result = claudeModService.send(sessionId, command);
      return { ok: result.ok === true, ...('code' in result ? { code: String(result.code) } : {}) };
    },
    // Steering is on because the app now renders the row a mid-turn append leaves. It stays a
    // switch rather than a constant so it can be turned off without a rebuild if that row ever
    // stops rendering.
    steeringEnabled: () => CLAUDE_MOD_STEERING,
    // Whether the terminal's turn is running, straight from the mod's own `turn.start` /
    // `turn.complete`. This is what makes a prompt a prompt and a steer a steer: the row's folded
    // status cannot answer it, and guessing from `needs-input` used to turn every prompt typed
    // after a released approval card into a mid-turn append that went nowhere.
    turnRunning: (sessionId) => claudeModService.currentTurn(sessionId) !== '',
    // When the mod last said the turn ended: a history read restates only a run that started before.
    turnEndedAt: (sessionId) => claudeModService.turnEndedAt(sessionId),
    // What a card showed that the transcript does not record, so a reload draws it the same way.
    cardNote: (sessionId, requestId) => claudeModService.cardNote(sessionId, requestId),
    // The cards still open for the session, for a seat that attaches after they were drawn: a
    // question is offered whether or not a seat is open yet.
    openCards: (sessionId) => claudeModService.openCards(sessionId),
    // Claude's own reading of the context window, for a seat that attaches between two mod reports.
    contextUsage: (sessionId) => claudeModService.contextUsage(sessionId),
  } : undefined,
})); // Claude Code — observe (transcript-JSONL tail); resume is Take over; live is the cosyncing mod
// Kimi Code — observe for every session (kimi web HTTP + WS), plus Drive for
// the ones cosyncing itself created. Foreground clients explicitly request
// `mode=live`; background resident tabs stay on the authority-free bare owner.
// A session this broker process did not create stays observe-only and
// fail-closed: a terminal `kimi -S` may own it, and two writers silently fork
// one Kimi journal. That rule, not configuration, is what makes Drive safe —
// the `COSYNCING_KIMI_DRIVE` rollout gate it used to sit behind is gone, having
// only ever meant that the surface most users would meet was the one that never
// shipped. Registered
// UNCONDITIONALLY: the old `COSYNCING_ENABLE_KIMI` gate was never a capability
// decision — the adapter was finished — but `/api/agents` was not
// revision-filtered, so one kimi row made a pre-tolerance client throw on the
// unknown integration kind and lose its WHOLE roster. A flag answered that by
// denying Kimi to everyone, including the clients that could read it and a
// managed service that could never set it. The route now filters per client
// against each adapter's declared minimum revision, which settles the same
// question without asking an operator to know a variable name.
// Source-only test hook: shortens the Kimi poll tick (10 s), which confirms a foreign write after two quiet polls.
// A packaged build never reads it.
const kimiTestPollMs = BUILD_INFO.packaged ? 0 : Number(process.env.COSYNCING_TEST_KIMI_POLL_MS);
registry.register(new KimiAdapter(Number.isFinite(kimiTestPollMs) && kimiTestPollMs >= 50
  ? { observe: { pollIntervalMs: kimiTestPollMs } }
  : {}));
// DeepSeek Harness — live-only Drive against an EXTERNAL `dsh web` host: a
// process that exists with or without this broker and is never configured by
// it. Whether this broker may START one depends on how it was launched: the
// INSTALLED SERVICE carries `COSYNCING_DSH_MANAGED_HOST=1` in its durable
// environment, so a packaged cosyncing starts, supervises, and stops the host
// its agent needs; a FOREGROUND broker has no such environment unless the
// operator sets it, so a source checkout observes and touches nothing by
// default. Neither posture can reach a host it did not start: authorization
// only permits acting on a process this broker can prove is its own. dsh is
// server-first: one host
// process owns the append-only session log and every client (its own browser UI
// included) is a peer of it, so there is no ownership arbitration, no resume to
// offer, and no observe mode — the host serves one undifferentiated client
// contract, and calling a full-authority connection "observe" would be a lie.
// Registered UNCONDITIONALLY, for the reason given above Kimi. The old
// `COSYNCING_ENABLE_DSH` gate carried a second reason as well — with no host
// running, every action on the row fails — but that is a diagnosis to SHOW,
// not a registration question. An operator who has not started `dsh web` is
// better served by an agent that says so than by one that stays invisible
// unless they already knew to set a variable.
registry.register(new DshAdapter(dshAdapterOptions()));
// Antigravity — observe (transcript-JSONL replay + tail) for every conversation,
// plus Drive on an explicit `?mode=resume`: a broker-owned
// `agy --conversation <id> --input-format stream-json` child that starts on the
// FIRST prompt and never on attach, because every `agy` invocation pays a full
// workspace init. Discovery is FILE-BACKED — there is no daemon, no socket and
// nothing listening between invocations — so there is no managed host to start,
// supervise or stop, and no host address to configure. Registered
// UNCONDITIONALLY and with no `minimumClientRevision`: its integration kind and
// both its attach modes predate every client-decode tolerance, so no released
// client loses its roster over this row. agy records no per-conversation mode,
// so the mode the app last drove a conversation with comes back from the
// broker's own record of its sends, across a restart.
registry.register(new AgyAdapter({
  resolveStoredCurrentMode: (info) => sessionMetadata.currentModeHint(info),
}));

let latestBrokerHealth: BrokerHealthSnapshot;
let attentionService: AttentionService;
let wakePush: WakePushRegistry;
let wakeCoalescer: DeviceWakeCoalescer;
let attentionScheduler: AttentionReminderScheduler;
let brokerHealthAttention: BrokerHealthAttentionReconciler;
let healthReconcileQueued = false;

const brokerHealth = new BrokerHealthMonitor({
  stateRoot: setupStateHome(),
  artifactRoot: artifactCacheRoot(),
  onChange: (snapshot) => {
    latestBrokerHealth = snapshot;
    scheduleBrokerHealthAttentionReconcile();
  },
});
latestBrokerHealth = brokerHealth.snapshot();

let artifactFallbackRoot: string | undefined;
let artifactStore: ArtifactStore;
try {
  artifactStore = new ArtifactStore(ARTIFACT_BROKER_SOURCE, artifactCacheRoot(), {
    legacyBrokerSources: LEGACY_ARTIFACT_BROKER_SOURCES,
    onPersistenceResult: (result) => { brokerHealth.recordStoreWrite('artifact-store', result.ok); },
    exportGeneration: ARTIFACT_EXPORT_GENERATION_TEST,
  });
} catch (error) {
  brokerHealth.recordStoreWrite('artifact-store', false);
  console.error(`${LOG_PREFIX} artifact cache unavailable; using a process-local fallback: ${error instanceof Error ? error.message : String(error)}`);
  artifactFallbackRoot = mkdtempSync(join(os.tmpdir(), 'cosyncing-artifacts-fallback-'));
  artifactStore = new ArtifactStore(ARTIFACT_BROKER_SOURCE, artifactFallbackRoot, {
    legacyBrokerSources: LEGACY_ARTIFACT_BROKER_SOURCES,
    onPersistenceResult: (result) => { brokerHealth.recordStoreWrite('artifact-store', result.ok); },
    exportGeneration: ARTIFACT_EXPORT_GENERATION_TEST,
  });
}

// R2 rule 18: orderly shutdown calls this function explicitly, while the process exit listener is the
// synchronous last resort for an uncaught exception. Export attachments contain redacted transcripts and
// must not survive the broker process. SIGKILL, a Windows terminate and hard runtime aborts run neither;
// the start sweep after the listener binds (`sweepStaleExportAttachments`) removes what they leave.
function cleanupTransientArtifactsSync(): void {
  try {
    artifactStore.clearExportAttachments();
  } catch {
    /* best effort during process teardown */
  }
  if (!artifactFallbackRoot) return;
  try {
    rmSync(artifactFallbackRoot, { recursive: true, force: true });
  } catch {
    /* best effort during process teardown */
  }
}
process.on('exit', cleanupTransientArtifactsSync);

// Test hook (source runs only): the e2e suites move attention, push and protocol-journal time
// through a file.
const attentionClock = createBrokerClock({
  packaged: BUILD_INFO.packaged,
  file: process.env.COSYNCING_TEST_CLOCK_FILE,
});
attentionService = new AttentionService({
  store: {
    now: attentionClock.now,
    onPersistenceResult: (ok) => { brokerHealth.recordStoreWrite('attention-store', ok); },
    onStartupResult: (ok, detailCode) => { brokerHealth.recordStoreStartup('attention-store', ok, detailCode); },
    onWarning: (message) => console.warn(`${LOG_PREFIX} ${message}`),
    onChange: () => { void attentionScheduler?.tick().catch(() => {}); },
  },
  policy: { now: attentionClock.now },
});
const codexConfigFreshness = createCodexConfigFreshnessProbe();
const runtimeUpdates = new RuntimeUpdateCoordinator([
  createCodexRuntimeUpdateProvider({
    readVersion: readCodexDaemonVersion,
    readDaemonHealth: inspectCodexDaemonHealth,
    readConfigFreshness: (version) => codexConfigFreshness.inspect(version),
    loadedThreads: queryCodexLoadedThreadActivitiesStrict,
    policy: getCodexUpdatePolicy,
    restart: restartCodexDaemon,
    readRestartInput: readCodexDaemonReceiptFingerprint,
  }),
  createOpencodeRuntimeUpdateProvider({
    readVersions: readManagedOpencodeVersions,
    isBusy: () => {
      const backend = registry.get('opencode');
      return typeof backend?.anySessionBusy === 'function' ? backend.anySessionBusy() : true;
    },
    restart: () => restartManagedOpencodeRuntime(() => !shuttingDown),
  }),
], {
  onStatus: (status) => attentionService.reconcileRuntimeStatus(status),
  restartAllowed: () => !shuttingDown,
});
const runtimeUpdateStatusTtlMs = Math.max(0, envNumber('COSYNCING_RUNTIME_UPDATE_STATUS_TTL_MS', 60_000));
const authFailureAttention = new AuthFailureAttentionTracker({ now: attentionClock.now });
const BROKER_DESCRIPTOR = Object.freeze({
  version: BUILD_INFO.version,
  contract: Object.freeze({ ...BROKER_CONTRACT }),
});
// The runtime this broker runs under decides whether a release that raises the Bun floor is an ordinary
// update (`cosy update` installs the pinned Bun) or one this install must be told it cannot apply itself.
const brokerUpdateChecker = new BrokerUpdateChecker({
  buildInfo: BUILD_INFO,
  ...(APPLICATION_IDENTITY.runtimeVersion ? { runtimeVersion: APPLICATION_IDENTITY.runtimeVersion } : {}),
  ...(APPLICATION_IDENTITY.runtimePath ? { runtimePath: APPLICATION_IDENTITY.runtimePath } : {}),
  ...(process.env[BUN_RUNTIME_OVERRIDE_VARIABLE]?.trim() ? { runtimeOverridden: true } : {}),
});
const transportPairings = new TransportPairingRegistry({
  broker: BROKER_DESCRIPTOR,
  ttlMs: TRANSPORT_PAIRING_TTL_MS,
});
// The in-app update surface stores durable plans and jobs for this installation. The handoff
// deliberately reuses the same confirmed CLI upgrader the owner-only trigger uses, scoped to the
// broker, so a phone-driven update and a terminal-driven one are the same engine and cannot drift.
// What is described here is how this host's upgrader is reached; what it does with a commit --
// re-read the channel, honour the job's pin, and ask for authority at the moment it schedules --
// is `handoffBrokerUpdate`, which runs under test rather than living in a wiring callback where a
// revocation could race its own network wait unnoticed.
const updateManagement = openUpdateManagementHost({
  isPeerActive: (id, generation) => transportPairings.isPeerGenerationActive(id, generation, 'drive'),
  home: setupStateHome(),
  buildInfo: BUILD_INFO,
  updater: {
    checker: brokerUpdateChecker,
    service: SERVICE_BOUNDARY,
    executablePath: APPLICATION_IDENTITY.applicationPath,
    ...(APPLICATION_IDENTITY.runtimePath ? { runtimePath: APPLICATION_IDENTITY.runtimePath } : {}),
    cacheRoot: artifactCacheRoot(),
    userHome: os.homedir(),
  },
});
const serverRoutes = new ServerRoutes(setupStateHome(), PORT, transportPairings.routeIdentity());
function connectionCheck(principal: AuthenticatedPrincipal) {
  const authorization = artifactAuthorization(principal);
  return { capability: 'server-routes-v1' as const, identityPublicKey: serverRoutes.identityPublicKey,
    // Owner credentials can rotate without changing the logical account.
    // Ticket and storage authorization still use their credential-bound scope.
    principalId: principal.kind === 'owner' ? 'owner' : authorization.principalId,
    authGeneration: authorization.authGeneration, contract: BROKER_CONTRACT };
}
// Test hook (source runs only): a short ticket lifetime makes expiry observable without waiting 30 s.
const wsAuthTickets = new WsAuthTicketRegistry(
  BUILD_INFO.packaged ? {} : { ttlMs: envNumber('COSYNCING_TEST_WS_TICKET_TTL_MS', 0) || undefined },
);
const mediaPreviewTickets = new MediaPreviewTickets();
const storageManagement = new StorageService({
  home: setupStateHome(),
  serverIdentity: serverRoutes.identityPublicKey,
  artifacts: artifactStore,
  uploads: () => uploadStaging,
  liveCwds: () => liveSessionCwds(),
  now: attentionClock.now,
  protectedSession: (tool, id, artifact) => mediaPreviewTickets.referencesArtifact(tool, id, artifact)
    || hub.getConns(tool, id).some((connection) => connection.status !== 'idle'),
  principalActive: (principal) => !shuttingDown && principal === `owner:${TOKEN ? tokenHash(TOKEN) : SOURCE_DEVELOPMENT_CREDENTIAL_ID}`,
  changed: (tool, id, artifactKey) => {
    const artifact = artifactStore.removedArtifact(tool, id, artifactKey);
    if (!artifact) return;
    for (const connection of hub.getConns(tool, id)) connection.publishArtifactRetirement(artifact);
  },
});

async function serveMediaPreview(binding: MediaPreviewBinding, req: Request, requestActive?: () => boolean): Promise<Response> {
  const principal = principalFromWsTicket(binding.principal);
  if (principal.kind === 'peer' && !transportPairings.isPeerGenerationActive(principal.peerId, principal.authGeneration)) {
    return new Response('Preview expired', { status: 403 });
  }
  const resource = `/api/sessions/${encodeURIComponent(binding.tool)}/${encodeURIComponent(binding.sessionId)}`;
  const denied = requestAuthorizationDenied(principal,
    binding.path !== undefined ? `${resource}/fs/download` : `${resource}/artifact/${encodeURIComponent(binding.artifactId!)}`, 'GET');
  if (denied) return denied;
  if (binding.artifactId !== undefined) {
    return artifactStore.serveMediaPreview(binding.tool, binding.sessionId, binding.artifactId, req, requestActive);
  }
  const gate = fsTrustGate();
  if (gate) return gate;
  if (!binding.workspaceRoot) return new Response('Workspace not found', { status: 404 });
  try { return serveWorkspaceMedia(binding.workspaceRoot, binding.path!, req, FILE_REACH); }
  catch (error) { return sessionBrowseErrorResponse(error); }
}
// Test hooks (source runs only): journal retention follows the movable test clock, and a small
// entry cap makes bounded eviction observable without ten thousand mutations.
const protocolJournalTestMaxEntries = BUILD_INFO.packaged
  ? 0
  : envNumber('COSYNCING_TEST_PROTOCOL_JOURNAL_MAX_ENTRIES', 0);
const protocolJournal = new ProtocolJournal({
  now: attentionClock.now,
  ...(protocolJournalTestMaxEntries > 0
    ? { maxIdempotencyEntries: protocolJournalTestMaxEntries, maxTicketEntries: protocolJournalTestMaxEntries }
    : {}),
  onWarning: (message) => console.warn(`${LOG_PREFIX} ${message}`),
});
const rosterRevision = new RosterRevisionStore(
  Math.max(32, Math.floor(envNumber('COSYNCING_ROSTER_DELTA_JOURNAL', 512))),
);
const rosterWindowRevisions = new Map<number, RosterRevisionStore>();
const rosterWindowExpiresAt = new Map<number, number>();
// Custom day ranges must not retain a whole roster/journal for every value the
// user has tried. Tiny cursor floors survive eviction so old feeds reset safely.
const rosterWindowCursorFloors = new Map<number, number>();
const rosterWindowUsers = new Map<number, number>();
// A small source-fixture limit exercises eviction without repeated expensive
// native discovery on Windows. Packaged brokers always retain the normal 16.
const MAX_DORMANT_ROSTER_WINDOWS = BUILD_INFO.packaged ? 16
  : Math.max(1, Math.min(16, Math.floor(envNumber('COSYNCING_TEST_ROSTER_WINDOW_LIMIT', 16))));

function retainRosterWindow(windowMs: number | undefined): () => void {
  if (windowMs === undefined) return () => {};
  rosterWindowUsers.set(windowMs, (rosterWindowUsers.get(windowMs) ?? 0) + 1);
  return () => {
    const remaining = (rosterWindowUsers.get(windowMs) ?? 1) - 1;
    if (remaining) rosterWindowUsers.set(windowMs, remaining);
    else rosterWindowUsers.delete(windowMs);
    pruneRosterWindows();
  };
}

function pruneRosterWindows(): void {
  for (const [windowMs, store] of rosterWindowRevisions) {
    if (rosterWindowRevisions.size <= MAX_DORMANT_ROSTER_WINDOWS) break;
    if (rosterWindowUsers.has(windowMs) || rosterPollClients.has(windowMs)) continue;
    // Recent views share a discovery scope; evicting a view cannot evict the
    // active reading used by the other recent views.
    if (windowMs > ROSTER_RECENT_WINDOW_MS && !rosterSweeps.forget(String(windowMs))) continue;
    rosterWindowCursorFloors.set(windowMs, store.revision + 1);
    rosterWindowRevisions.delete(windowMs);
    rosterWindowExpiresAt.delete(windowMs);
    rosterSafetyReconciledAt.delete(String(windowMs));
    for (const key of rosterRepresentations.keys()) {
      if (key.startsWith(`${windowMs}ms|`)) rosterRepresentations.delete(key);
    }
  }
}

function rosterRevisionForWindow(windowMs: number | undefined): RosterRevisionStore {
  if (windowMs === undefined) return rosterRevision;
  let store = rosterWindowRevisions.get(windowMs);
  if (!store) {
    // A gap forces a reconnecting client to take a fresh snapshot after eviction.
    store = new RosterRevisionStore(
      Math.max(32, Math.floor(envNumber('COSYNCING_ROSTER_DELTA_JOURNAL', 512))),
      rosterWindowCursorFloors.get(windowMs) ?? 0,
    );
  }
  rosterWindowRevisions.delete(windowMs);
  rosterWindowRevisions.set(windowMs, store);
  return store;
}

/** Fan a native/live mutation into only the bounded views already in use. */
function observeRosterViews(info: SessionInfo): void {
  const decorated = decorateSession({ ...info, machine: MACHINE });
  rosterRevision.observe(decorated, MACHINE);
  const now = attentionClock.now();
  for (const [windowMs, store] of rosterWindowRevisions) {
    if (filterSessionsByWindow([decorated], windowMs, now, pins.includes).length > 0) {
      store.observe(decorated, MACHINE);
      if (decorated.status === 'idle' && !pins.includes(decorated)) {
        const timestamp = decorated.updatedAt ?? decorated.createdAt;
        if (timestamp !== undefined) {
          const expiry = timestamp + windowMs + 1;
          rosterWindowExpiresAt.set(
            windowMs,
            Math.min(rosterWindowExpiresAt.get(windowMs) ?? expiry, expiry),
          );
        }
      }
    } else {
      store.remove(MACHINE, decorated.tool, decorated.id);
    }
  }
}
// Durable shared composer drafts (DR1): survives zero-client owner eviction and
// broker restart; ManagedConn keeps only the low-latency fan-out cache.
const draftStore = new SharedDraftStore({
  // Test hooks (source runs only): retention runs on the movable test clock, and a suite can lower
  // the non-empty draft cap to observe LRU eviction without hundreds of sessions.
  now: attentionClock.now,
  maxSessions: BUILD_INFO.packaged ? undefined : envNumber('COSYNCING_TEST_DRAFT_MAX_SESSIONS', 0) || undefined,
  onPersistenceError: (error) =>
    console.error(`${LOG_PREFIX} shared draft store persistence failed: ${error instanceof Error ? error.message : String(error)}`),
});
// The latest roster row seen for each session, from sweeps and watcher snapshots. Declared before
// the Hub, whose connections read their lineage from it as they are created.
const latestSessionInfoByKey = new Map<string, SessionInfo>();
const MAX_LATEST_SESSION_INFO = 1024;
const latestSessionKey = (tool: string, id: string): string => `${tool}\0${id}`;
const titleObservationEpoch = Symbol('titleObservationEpoch');
const watcherObservationStartedAt = Symbol('watcherObservationStartedAt');
let titleMutationEpoch = 0;
const acceptedSessionTitles = new Map<string, { epoch: number; acceptedAt: number; title?: string; pending: boolean }>();
// Test hook (source runs only): a short zero-client eviction grace makes eviction and restore observable in a suite.
const HUB_EVICT_GRACE_MS = BUILD_INFO.packaged ? 15000 : envNumber('COSYNCING_TEST_HUB_EVICT_GRACE_MS', 0) || 15000;
const hub = new Hub(registry, HUB_EVICT_GRACE_MS, artifactStore, {
  beginSessionInfoRead: () => {
    const epoch = titleMutationEpoch;
    const startedAt = performance.now();
    // Qualify this snapshot at admission without leaving a stale observation
    // tag on a mutable connection's later native title updates.
    return (info) => retainAcceptedSessionTitle(info, epoch, startedAt);
  },
  onMessage: (info, message) => {
    void attentionService.handleMessage(attentionSessionView(info, (tool, id) => sessionMetadata.titleOf(tool, id)), message).catch((error) =>
      console.error(`${LOG_PREFIX} attention message reconciliation failed for ${info.tool}:${info.id}: ${String(error)}`));
  },
  onSessionEnded: (info) => {
    void attentionService.handleSessionEnded(info).catch((error) =>
      console.error(`${LOG_PREFIX} attention session-end reconciliation failed for ${info.tool}:${info.id}: ${String(error)}`));
  },
  onControlTransition: (transition) => {
    console.info(`${LOG_PREFIX} session-control-transition ${JSON.stringify({
      source: `${MACHINE}:${transition.tool}:${transition.sessionId}`,
      path: transition.path,
      from: transition.from,
      to: transition.to,
      cause: transition.cause,
      intentional: transition.intentional === true,
      observedAt: transition.observedAt,
    })}`);
  },
  onObservationLost: (info) => {
    void attentionService.handleObservationLost(info).catch((error) =>
      console.error(`${LOG_PREFIX} attention observation-loss cleanup failed for ${info.tool}:${info.id}: ${String(error)}`));
  },
  onPendingWithdrawn: (info, requestIds) => {
    void attentionService.handlePendingWithdrawn(info, requestIds).catch((error) =>
      console.error(`${LOG_PREFIX} attention pending reconciliation failed for ${info.tool}:${info.id}: ${String(error)}`));
  },
  onLeaseDenied: () => {
    // The cap is intentionally not an outage. The warning is already visible in Hub logs; health
    // remains reserved for persistence and disk failures.
  },
  onSessionInfo: (info) => {
    rosterPublication.publishOwnerFrame(info);
  },
  decorateSessionInfo: decorateSession,
  // A new connection starts from the lineage the roster already shows for it. The cache is keyed by
  // id and by nativeId, so only a row that IS this session answers.
  discoveredSession: (tool, id) => {
    const row = latestSessionInfoByKey.get(latestSessionKey(tool, id));
    return row?.tool === tool && row.id === id ? row : undefined;
  },
  // The app-created record is the broker's, not a device's: it lets every paired client reopen Drive
  // for a session the app made, and terminal handoff withdraws it for all of them at once.
  driveRestoreEligible: (info) => sessionMetadata.wasAppCreatedSession(info),
  onDriveHandedOff: (info) => {
    safeRecordMetadata('mutate', () => sessionMetadata.revokeAppCreatedSession(info));
  },
}, draftStore);
// R0c.1: the ONE qualified roster-publication boundary. Exact managed-connection frames and adapter
// watcher snapshots both journal through it, so an inferred snapshot from a scan that is still
// catching up can never retire (or resurrect) an exact live turn in the roster delta journal.
// Watcher→Hub reconciliation is serialized/coalesced per exact native identity when available;
// complete discovery owns cross-incarnation selection, and generation-less watcher frames cannot
// reverse it. Owner replacement during an in-flight reattach is fenced in Hub.refreshExternalSession.
const nativePublicationAuthority = new NativeIncarnationPublicationAuthority();
const rosterPublication = createRosterPublicationBoundary({
  liveOwners: () => hub.liveSnapshot(),
  publish: (info) => observeRosterViews(hub.projectSessionInfo(info)),
  acceptWatcher: (info) => nativePublicationAuthority.acceptsWatcher(info),
  onWatcherAccepted: (info) => {
    sessionMetadata.observeNative(info);
    Object.assign(info, qualifyNativeSessionInfo(info));
    hub.adoptDiscoveredTitles((tool, id) => tool === info.tool && id === info.id ? info : undefined);
    rememberLatestSessionInfo(info);
  },
  reconcile: (info) => hub.refreshExternalSession({ ...info, machine: MACHINE }, qualifyNativeSessionInfo),
  onReconcileError: (err, info) =>
    console.error(`${LOG_PREFIX} session-info refresh failed for ${info.tool}:${info.id}`, err),
});
wakePush = new WakePushRegistry(setupStateHome(), {
  now: attentionClock.now,
  isPeerGenerationActive: (peerId, authGeneration) =>
    transportPairings.isPeerGenerationActive(peerId, authGeneration),
});
const webPushDelivery: WebPushDeliveryDependencies & { vapid: WebPushVapidKeyStore } = {
  store: attentionService.store,
  vapid: new WebPushVapidKeyStore(setupStateHome(), { warn: (message) => console.warn(`${LOG_PREFIX} ${message}`) }),
  revoke: (registration) => wakePush.revokeForDispatch(registration),
  warn: (message) => console.warn(`${LOG_PREFIX} ${message}`),
};
// Complete every revision-17 security-store migration before starting a timer, dispatcher, or
// HTTP listener. Constructor persistence failures escape module startup, so partial migration can
// only be retried idempotently and can never advertise a ready contract-17 broker.
const scheduleStore = new ScheduleStore({
  // Test hook (source runs only): scheduled sends keep time on the movable test clock.
  now: attentionClock.now,
  onPersistenceError: (error) =>
    console.error(`${LOG_PREFIX} schedule store persistence failed: ${error instanceof Error ? error.message : String(error)}`),
});
completeAuthorizationProvenanceMigration(setupStateHome());
wakeCoalescer = new DeviceWakeCoalescer({
  // Test hook (source runs only): a short window makes the trailing wake observable in seconds.
  windowMs: BUILD_INFO.packaged ? undefined : envNumber('COSYNCING_TEST_WAKE_COALESCE_WINDOW_MS', 0) || undefined,
  // A trailing coalesced wake may outlive peer revocation. Resolve it again at the final provider
  // boundary so a removed registration or stale authentication generation cannot dispatch.
  dispatch: (registration) => dispatchWakePush(wakePush.getForDispatch(registration.deviceId)),
  onError: (error, registration) =>
    console.warn(`${LOG_PREFIX} opaque wake failed for ${registration.deviceId}: ${error instanceof Error ? error.message : String(error)}`),
});
brokerHealthAttention = new BrokerHealthAttentionReconciler({
  attentionService,
  machine: MACHINE,
  now: attentionClock.now,
  requestDirectWake: () => {
    // A web push shows an event, so a bare wake has nothing to show; the event itself is delivered.
    for (const registration of wakePush.listForDispatch()) {
      if (registration.platform !== 'webpush') void wakeCoalescer.request(registration).catch(() => {});
    }
  },
});
attentionScheduler = new AttentionReminderScheduler(attentionService.store, {
  now: attentionClock.now,
  listDeviceIds: () => wakePush.listForDispatch().map((registration) => registration.deviceId),
  deviceAlertsStartAt: (deviceId) => {
    const registration = wakePush.listForDispatch().find((item) => item.deviceId === deviceId);
    return registration ? webPushAlertsStartAt(registration) : undefined;
  },
  dispatchReservation: async (delivery) => {
    const registration = wakePush.getForDispatch(delivery.deviceId);
    if (registration.platform === 'webpush') await deliverWebPush(delivery, registration, webPushDelivery);
    else await wakeCoalescer.request(registration);
  },
  onError: (error) =>
    console.warn(`${LOG_PREFIX} attention wake reservation failed: ${error instanceof Error ? error.message : String(error)}`),
});
attentionScheduler.start();
// A moved test clock runs the pass a timer due at the new time would have run.
attentionClock.onMove(() => { void attentionScheduler.tick().catch(() => {}); });

// ── Scheduled sends (part-3 #50) ─────────────────────────────────────────────
// Store + timer loop; delivery/notification wiring lives in deliverScheduledSend /
// recordScheduleOutcomeAttention below (hoisted function declarations).
const scheduleRunner = new ScheduledSendRunner(scheduleStore, {
  now: attentionClock.now,
  deliver: (schedule) => deliverScheduledSend(schedule),
  onOutcome: (schedule, outcome, error) => recordScheduleOutcomeAttention(schedule, outcome, error),
  onError: (error) =>
    console.warn(`${LOG_PREFIX} scheduled-send runner error: ${error instanceof Error ? error.message : String(error)}`),
});
scheduleRunner.start();
// A moved test clock fires whatever came due, as the runner's own timer would have.
attentionClock.onMove(() => { void scheduleRunner.tick().catch(() => {}); });
const scheduledConnectionReleaseTimers = new Set<ReturnType<typeof setInterval>>();

/** Runs one scheduled send end-to-end. D6: identical to a composer prompt — attach the way the app
 *  would, pass the SAME control gates, and carry NO agent/permissionMode overrides so the session's
 *  current settings apply. A new-session schedule's model is part of creating that session, not an
 *  override: its first prompt carries the model wherever the created session does not already run
 *  on it (see sendScheduledPrompt). Resolution means the prompt reached the agent. */
async function deliverScheduledSend(schedule: ScheduleRecord): Promise<ScheduleDeliveryResult> {
  if (schedule.kind === 'new-session') {
    const backend = registry.get(schedule.tool);
    if (!backend?.createSession) throw new Error(`tool '${schedule.tool}' cannot create sessions`);
    if (schedule.pendingSessionId) {
      // Retry-safe: a target session was already durably created for this occurrence; reuse it rather
      // than multiplying empty sessions after a restart or a failed prompt handoff. A model retired
      // since fails the occurrence, as it would before creation, rather than being sent anyway.
      await requireSupportedModelSelection(backend, schedule.model);
      const info = await discoverSession(schedule.tool, schedule.pendingSessionId);
      const mutated = await sendScheduledPrompt(schedule.tool, schedule.pendingSessionId, info, schedule.text, schedule.model);
      recordAndBroadcastAppMutation(mutated);
      return { createdSessionId: schedule.pendingSessionId };
    }
    await prepareBackendSessionCreation(backend);
    await requireSupportedModelSelection(backend, schedule.model);
    const info = await backend.createSession(
      normalizeCreateSessionOptions({
        directory: schedule.directory,
        title: schedule.title,
        model: schedule.model,
      }),
    );
    safeRecordMetadata('create', () => {
      sessionMetadata.recordAppCreatedSession(info);
      if (!backend.renameSession && schedule.title?.trim()) {
        sessionMetadata.renameSession(schedule.tool, info.id, schedule.title);
      }
      return true;
    });
    // Persist before prompt handoff. If the broker restarts or the prompt handoff fails, retry the
    // same newly created session rather than multiplying empty sessions.
    if (!scheduleStore.recordPendingSession(schedule.id, info.id)) {
      throw new Error('schedule is no longer live after creating its target session');
    }
    const mutated = await sendScheduledPrompt(schedule.tool, info.id, info, schedule.text, schedule.model);
    recordAndBroadcastAppMutation(mutated);
    return { createdSessionId: info.id };
  }
  const id = schedule.sessionId ?? '';
  // Discovery is advisory only (it picks the attach mode the app would pick). A DEFERRED app-created
  // session (e.g. Claude no-prompt create: no transcript until its first prompt) is attachable but
  // not yet on disk — so a discovery miss must not fail the schedule; the attach ladder decides.
  const info = await discoverSession(schedule.tool, id);
  const mutated = await sendScheduledPrompt(schedule.tool, id, info, schedule.text);
  recordAndBroadcastAppMutation(mutated);
  return {};
}

/** Does a session that reports `current` already run on `selection`? An effort the session does not
 *  report is not evidence that it runs on the chosen one. */
function sessionRunsOnModel(info: SessionInfo, selection: ModelSelection): boolean {
  const current = info.currentModel;
  if (!current) return false;
  if (current.providerID !== selection.providerID || current.modelID !== selection.modelID) return false;
  if ((current.variant ?? undefined) !== (selection.variant ?? undefined)) return false;
  if (selection.serviceTier !== undefined && info.currentServiceTier !== selection.serviceTier) return false;
  return selection.reasoningEffort === undefined || current.reasoningEffort === selection.reasoningEffort;
}

/** `model` is a new-session schedule's chosen model. Some agents apply it when the session is created
 *  (Claude argv, a Codex thread, a Pi model change); OpenCode's create cannot take one, so the model
 *  only takes effect on the prompt, the way the composer sends it. The first prompt therefore carries
 *  the model exactly when the attached session does not already report running on it. Sending it
 *  unconditionally would trip agents that apply it at create and refuse a per-turn model. */
async function sendScheduledPrompt(
  tool: string,
  id: string,
  info: SessionInfo | undefined,
  text: string,
  model?: ModelSelection,
): Promise<SessionInfo> {
  const ensured: (AttachMode | undefined)[] = [];
  const ensure = async (mode: AttachMode | undefined) => {
    const mc = await hub.ensure(tool, id, mode);
    ensured.push(mode);
    return mc;
  };
  // Mode ladder: first the mode the app would use for this session's control state, then the explicit
  // Drive path. hub.ensure() folds a '#resume' request onto a pinned/driving/live base owner, so this
  // can never spawn a rival writer against a synced terminal — it lands on the base conn and the
  // canPrompt gate below answers honestly (e.g. answer-only Claude hooks sync → fail + notify).
  const first = info ? createdSessionAttachMode(info) : undefined;
  const ladder: (AttachMode | undefined)[] = first === 'resume' ? ['resume'] : [first, 'resume'];
  let lastError: unknown;
  for (const mode of ladder) {
    let mc: ManagedConn;
    try {
      mc = await ensure(mode);
    } catch (err) {
      lastError = err;
      continue;
    }
    if (!canPromptSession(mc.conn.info)) {
      lastError = new Error(mc.conn.info.control?.drive.reason || 'this session cannot accept remote prompts right now');
      continue;
    }
    const promptModel = model && !sessionRunsOnModel(mc.conn.info, model) ? model : undefined;
    try {
      await mc.conn.sendPrompt({ text, ...(promptModel ? { model: promptModel } : {}) });
    } catch (err) {
      for (const m of ensured) hub.release(tool, id, m);
      throw err;
    }
    const fresh = freshestMutationInfo(mc);
    releaseScheduledConnsWhenIdle(tool, id, ensured, mc);
    return fresh;
  }
  for (const mode of ensured) hub.release(tool, id, mode);
  throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'could not attach the target session'));
}

/** No client ever attaches to a scheduler-owned connection, so the Hub would keep it forever — but
 *  releasing right after sendPrompt would dispose it ~15s later and KILL the turn it just started
 *  (Claude Drive owns the agent process). Hold for at least a minute, then release once the run
 *  leaves 'working' (bounded). release() itself re-acquires an attention lease when a permission or
 *  question is still pending, so a turn that ends in "needs input" stays reachable. */
function releaseScheduledConnsWhenIdle(
  tool: string,
  id: string,
  modes: (AttachMode | undefined)[],
  mc: ManagedConn,
  capMs = 30 * 60_000,
): void {
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const elapsed = Date.now() - startedAt;
    if (elapsed < 60_000 || (mc.status === 'working' && elapsed < capMs)) return;
    clearInterval(timer);
    scheduledConnectionReleaseTimers.delete(timer);
    for (const mode of modes) hub.release(tool, id, mode);
  }, 5_000);
  (timer as unknown as { unref?: () => void }).unref?.();
  scheduledConnectionReleaseTimers.add(timer);
}

function scheduleTargetLabel(schedule: ScheduleRecord): string {
  if (schedule.kind === 'new-session') {
    return schedule.title || `new ${schedule.tool} session${schedule.directory ? ` in ${schedule.directory}` : ''}`;
  }
  return schedule.sessionTitle || `${schedule.tool} session ${String(schedule.sessionId ?? '').slice(0, 8)}`;
}

/** D8: failures and misses notify (kind 'scheduled-send-failed' → one-shot push); successes write a
 *  QUIET informational inbox row — silence on success would hide a broken schedule. */
async function recordScheduleOutcomeAttention(
  schedule: ScheduleRecord,
  outcome: ScheduleOutcome,
  error?: string,
): Promise<void> {
  const label = scheduleTargetLabel(schedule);
  const occurrence = schedule.lastFiredAt ?? Date.now();
  const targetSessionId = schedule.kind === 'message'
    ? schedule.sessionId
    : outcome === 'delivered'
      ? schedule.createdSessionId
      : schedule.lastFailedSessionId ?? schedule.pendingSessionId ?? schedule.createdSessionId;
  const action = targetSessionId
    ? { kind: 'open-session' as const, tool: schedule.tool, sessionId: targetSessionId }
    : { kind: 'open-attention-inbox' as const };
  try {
    if (outcome === 'delivered') {
      await attentionService.upsertEvent({
        dedupeKey: `scheduled-send:${schedule.id}:${occurrence}`,
        kind: 'scheduled-send',
        state: 'resolved',
        severity: 'informational',
        title: schedule.kind === 'message' ? 'Scheduled message delivered' : 'Scheduled session started',
        summary: schedule.kind === 'message'
          ? `Scheduled message delivered to ${label}.`
          : `Scheduled session created and its first message sent (${label}).`,
        action,
        agent: schedule.tool,
        sessionId: targetSessionId,
        sessionTitle: schedule.kind === 'message'
          ? schedule.sessionTitle
          : schedule.title,
        presentationRevision: 1,
        presentationStage: 'immediate',
      });
      return;
    }
    await attentionService.upsertEvent({
      dedupeKey: `scheduled-send-failed:${schedule.id}:${occurrence}`,
      kind: 'scheduled-send-failed',
      state: 'resolved',
      severity: 'action-required',
      title: outcome === 'missed' ? 'Scheduled send missed' : 'Scheduled send failed',
      summary: `${outcome === 'missed' ? 'Missed' : 'Failed'}: ${label}${error ? ` — ${error.slice(0, 300)}` : ''}`,
      action,
      agent: schedule.tool,
      sessionId: targetSessionId,
      sessionTitle: schedule.kind === 'message'
        ? schedule.sessionTitle
        : schedule.title,
      presentationRevision: 1,
      presentationStage: 'immediate',
    });
  } catch (err) {
    console.warn(`${LOG_PREFIX} scheduled-send attention write failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function scheduleBrokerHealthAttentionReconcile(): void {
  if (!attentionService || !brokerHealthAttention || healthReconcileQueued) return;
  healthReconcileQueued = true;
  queueMicrotask(() => {
    healthReconcileQueued = false;
    void brokerHealthAttention.reconcile(latestBrokerHealth).catch((error) =>
      console.error(`${LOG_PREFIX} broker-health attention reconciliation failed: ${String(error)}`));
  });
}

const tokdashQuotaEvaluator = new TokdashQuotaEvaluator();
// A cached window and its in-flight scan belong to just one listener.
let tokdashReportService: TokdashReportService | undefined;
function tokdashReports(baseUrl: string): TokdashReportService {
  if (tokdashReportService?.baseUrl !== baseUrl) {
    tokdashReportService = new TokdashReportService({
      baseUrl,
      cache: new TokdashReportCache({
        ttlMs: Math.max(0, envNumber('COSYNCING_TOKDASH_REPORT_CACHE_MS', 5 * 60_000)),
      }),
      identityTtlMs: Math.max(0, envNumber('COSYNCING_TOKDASH_FINGERPRINT_TTL_MS', 5 * 60_000)),
    });
  }
  return tokdashReportService;
}

async function reconcileTokdashQuota(): Promise<void> {
  const optedIn = getQuotaWarningsEnabled();
  try {
    const state = optedIn ? await tokdash.read(fetchTokdashQuota) : undefined;
    // Durable rows are reconciled too: a restart begins with an empty evaluator.
    await reconcileQuotaWarnings(attentionService, tokdashQuotaEvaluator.evaluate(state, { optedIn }).active, state);
  } catch (error) {
    // No reading says nothing about the limits. Resolving here made every short outage raise the
    // same warnings again.
    await expireQuotaWarnings(attentionService);
    console.warn(`${LOG_PREFIX} Tokdash quota snapshot unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!optedIn) return;
  try {
    const day = brokerLocalToday();
    const tokens = await tokdash.read((baseUrl) => fetchTokdashDayTokens(baseUrl, day));
    await reconcileDailyTokenMilestone(attentionService, day, tokens);
  } catch (error) {
    console.warn(`${LOG_PREFIX} Tokdash daily usage unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

brokerHealth.sampleCapacity();
brokerHealth.sampleCanaries();
brokerHealth.sampleDiagnostics();
const brokerHealthCapacityTimer = setInterval(() => brokerHealth.sampleCapacity(), 60_000);
const brokerHealthCanaryTimer = setInterval(() => brokerHealth.sampleCanaries(), 5 * 60_000);
const brokerHealthDiagnosticsTimer = setInterval(() => brokerHealth.sampleDiagnostics(), 60_000);
brokerHealthCapacityTimer.unref?.();
brokerHealthCanaryTimer.unref?.();
brokerHealthDiagnosticsTimer.unref?.();

const tokdashQuotaPollMs = Math.max(60_000, envNumber('COSYNCING_TOKDASH_QUOTA_POLL_MS', 10 * 60_000));
void reconcileTokdashQuota().catch((error) =>
  console.warn(`${LOG_PREFIX} initial Tokdash quota reconciliation failed: ${String(error)}`));
const tokdashQuotaTimer = setInterval(() => {
  void reconcileTokdashQuota().catch((error) =>
    console.warn(`${LOG_PREFIX} Tokdash quota reconciliation failed: ${String(error)}`));
}, tokdashQuotaPollMs);
tokdashQuotaTimer.unref?.();
// On a bridge teardown the registry calls back here to evict it from the Hub — which fans a clean
// `ended` frame to the attached phone before disposing (the reload/fork orphan fix). The grace window
// (how long a reload's bye is held open for the same-id re-hello) is overridable for fast tests.
const piBridge = new PiBridgeRegistry(
  (id, reason) => hub.evict('pi', id, reason),
  Number(process.env.COSYNCING_BRIDGE_GRACE_MS ?? 4000),
);
const piBridgeSweepTimer = setInterval(() => {
  const stale = piBridge.sweepStale(Date.now(), 60_000);
  if (stale.length) console.warn(`${LOG_PREFIX} removed ${stale.length} stale Pi bridge connection(s)`);
}, 30_000);
piBridgeSweepTimer.unref?.();
// The omp family shares the engine's registry but must carry the omp dialect explicitly — the
// constructor defaults to PI_DIALECT, and a forgotten argument compiles clean while stamping omp
// sessions with pi:run: keys and pi-bridge sources. Fail LOUDLY at construction instead.
if (OMP_DIALECT.toolId !== 'omp' || OMP_DIALECT.eventKeyNamespace !== 'omp:run:') {
  throw new Error('omp bridge registry requires OMP_DIALECT');
}
const ompBridge = new PiBridgeRegistry(
  (id, reason) => hub.evict('omp', id, reason),
  Number(process.env.COSYNCING_BRIDGE_GRACE_MS ?? 4000),
  OMP_DIALECT,
);
const ompBridgeSweepTimer = setInterval(() => {
  const stale = ompBridge.sweepStale(Date.now(), 60_000);
  if (stale.length) console.warn(`${LOG_PREFIX} removed ${stale.length} stale omp bridge connection(s)`);
}, 30_000);
ompBridgeSweepTimer.unref?.();
const uploadStaging = new UploadStaging({ maxBytes: UPLOAD_MAX_BYTES });
/** Cwds an attachment may still be referenced from, for the inbox grace rule. */
const liveSessionCwds = (): string[] => hub
  .liveSnapshot()
  .map((entry) => entry.info.cwd)
  .filter((cwd): cwd is string => typeof cwd === 'string' && cwd.length > 0);
/**
 * The one upload GC pass. Staging metadata expires; delivered attachments are
 * collected out of `<cwd>/.cosyncing/inbox`, which nothing used to clean.
 */
const sweepUploads = (): void => {
  uploadStaging.sweepExpired();
  const inbox = uploadStaging.sweepInboxes(Date.now(), { liveCwds: liveSessionCwds });
  // One line per sweep that did something, and a distinct one when the sweep
  // aborted: an aborted sweep and an empty one are otherwise the same silence,
  // and a host that is never collecting should not look like a tidy one.
  if (inbox.aborted) {
    console.warn(
      `${LOG_PREFIX} inbox sweep skipped: too many staging records to build the protected set`,
    );
  } else if (inbox.removed > 0) {
    console.log(
      `${LOG_PREFIX} collected ${inbox.removed} delivered attachment(s), `
      + `${inbox.bytes} byte(s), from ${inbox.roots} inbox(es)`,
    );
  }
};
// Test hook (source runs only): one period for both sweeps, so retention is observable in milliseconds.
const UPLOAD_SWEEP_TEST_MS = BUILD_INFO.packaged ? 0 : Math.max(0, envNumber('COSYNCING_TEST_UPLOAD_SWEEP_MS', 0));
const uploadGcTimer = setInterval(sweepUploads, UPLOAD_SWEEP_TEST_MS || 60 * 60 * 1000);
uploadGcTimer.unref?.();
// One sweep at start, off the startup path for real: a microtask would run at
// the next await of module evaluation, still ahead of `Bun.serve` below, and
// this sweep is synchronous fs work. The constructor's own `sweepExpired`
// already runs at start and broker start does enough IO as it is. Unref'd, so
// it never holds the process open on its own.
const startupSweepTimer = setTimeout(sweepUploads, UPLOAD_SWEEP_TEST_MS || 5_000);
startupSweepTimer.unref?.();
// Claude live-sync via HOOKS (Tier-1; replaces the archived claude/channel). An in-session PreToolUse hook
// relays permission/question prompts here and blocks for the phone's answer. Same adopt/evict lifecycle.
const claudeHooks = new ClaudeHooksRegistry(
  (id, reason) => hub.evict('claude', id, reason),
  Number(process.env.COSYNCING_BRIDGE_GRACE_MS ?? 4000),
);
function claudeHooksInfo(b: any, id: string, transcriptPath?: string): SessionInfo {
  const cwd = b?.cwd ? String(b.cwd) : undefined;
  const title = hub.getConn('claude', id)?.conn.info.title ?? '';
  // maintainer hard-requirement (issues-todo §"Model selector / effort / permission level" + doc-14): model and
  // permission mode must ALWAYS be shown for a synced session — locked, not hidden. Read the authoritative
  // current values from the transcript tail (the same source the Observe path uses); answer-only sync can't
  // inject /model or /mode, so the app keeps the pickers read-only. Emit NO value when the tool can't report
  // one (never invent a default) — effort isn't in the transcript tail, so it's intentionally omitted.
  const liveModel = (typeof b?.model === 'string' && b.model) ? b.model : (transcriptPath ? readLatestModel(transcriptPath) : undefined);
  const liveEffort = typeof b?.effort === 'string' && b.effort ? b.effort : undefined;
  const liveMode = transcriptPath ? readLatestPermissionMode(transcriptPath) : undefined;
  return {
    id, tool: 'claude', machine: MACHINE, title, titlePending: true, cwd, status: 'idle', attachMode: 'live',
    ...(liveModel ? { currentModel: { providerID: 'anthropic', modelID: String(liveModel), ...(liveEffort ? { reasoningEffort: liveEffort } : {}) } } : {}),
    ...(liveMode ? { currentMode: liveMode } : {}),
    control: {
      drive: { supported: false, state: 'unavailable', reason: `This Claude session is synced through ${PRODUCT_IDENTITY.productName} hooks — answer prompts and questions here.` },
      // answer-only: the hook can answer permission/question prompts but there is no live-prompt-inject path
      // (the channel was the only one, and it's archived) → the app keeps the composer read-only, cards active.
      terminalSync: { supported: true, syncAvailable: true, active: true, presence: 'shared', input: 'answer-only', label: 'Synced via hooks', note: `Connected through the ${PRODUCT_IDENTITY.productName} PreToolUse hook; answer its permission prompts and questions here.` },
    },
  };
}
// Contributor-only source harness. Packaged v1 ignores COSYNCING_CLAUDE_HOOKS even when inherited from an
// older development environment; source runs additionally require the explicit D14 development bypass.
if (CLAUDE_HOOKS_DEV_ENABLED && process.env.COSYNCING_CLAUDE_HOOKS && process.env.COSYNCING_CLAUDE_HOOKS !== '0') {
  try {
    const { path } = installClaudeHooks({ brokerUrl: BROKER_URL });
    console.log(`${LOG_PREFIX} Claude live-sync hooks installed → ${path} (broker ${BROKER_URL})`);
  } catch (e) {
    console.error(`${LOG_PREFIX} failed to install Claude live-sync hooks`, e);
  }
}

/** Get-or-create the pinned hooks connection for a session, adopting it into the Hub on first sight (so the
 *  roster shows it synced and a phone attach reuses it — same model as the Pi bridge). */
function ensureClaudeHooksConn(id: string, transcriptPath: string, b: any) {
  const existing = claudeHooks.get(id);
  if (existing) return existing;
  const conn = claudeHooks.hello(id, claudeHooksInfo(b, id, transcriptPath), transcriptPath);
  hub.adopt('claude', id, conn);
  return refreshRegisteredTitle('claude', id, conn).then(() => conn);
}

const titleLookupTickets = new WeakMap<SessionConnection, number>();
function refreshRegisteredTitle(tool: string, id: string, conn: SessionConnection): Promise<void> {
  const ticket = (titleLookupTickets.get(conn) ?? 0) + 1;
  titleLookupTickets.set(conn, ticket);
  const epoch = titleMutationEpoch;
  const backend = registry.get(tool);
  if (!backend?.resolveSessionTitle) return Promise.resolve();
  return backend.resolveSessionTitle(id).then((title) => {
    if (title === undefined || titleLookupTickets.get(conn) !== ticket
      || hub.getConn(tool, id)?.conn !== conn) return;
    const accepted = acceptedSessionTitles.get(latestSessionKey(tool, id));
    if (accepted && epoch < accepted.epoch) return;
    conn.info.title = title;
    delete conn.info.titlePending;
    hub.broadcastSessionWhere((info) => info === conn.info, decorateSession);
  }).catch(() => { /* Unavailable metadata preserves the registered identity and known title. */ });
}

// ── Claude true-sync mod socket ──
// One Unix socket in the state directory, spoken to by the cosyncing Claude mod over
// `$.http.fetch(url, { socketPath })`. It is not an HTTP route: it never touches the
// token-authenticated surface, so `route-authorization.ts` has no entry for it and the packaged
// 404 gate on the legacy hook legs stays exactly as it is.
// CLAUDE_MOD_ENABLED, CLAUDE_MOD_STEERING and the kill switch are defined up at the configuration,
// next to the snapshot they are read from, because the Claude adapter above is built from them.
const claudeModService: ClaudeModService = new ClaudeModService({
  hub: (sessionId) => {
    const mc = hub.getConn('claude', sessionId);
    return mc ? { clientCount: mc.clientCount, conn: mc.conn } : undefined;
  },
  hubAll: (sessionId) => hub.getConns('claude', sessionId).map((mc) => ({ clientCount: mc.clientCount, conn: mc.conn })),
  // The permission mode that gates a hold lives in the session transcript, and the registration's
  // own cwd is the only honest way from a session id to that file.
  transcriptPath: (sessionId) => findClaudeTranscript(sessionId, claudeModService.registrationFor(sessionId)?.cwd),
  killSwitch: claudeTrueSyncKillSwitch,
  sessionTitle: (sessionId) => latestSessionInfoByKey.get(latestSessionKey('claude', sessionId))?.title,
  // The mod's own report of its session. Nothing was wired here for a whole review round, which
  // meant a refused command and a pid that stopped being provable both vanished silently.
  onEvent: (event) => {
    void noteClaudeModEvent(event);
  },
  // A registration is the terminal's first word about itself. It is logged with what the kernel
  // said, because "which process is this and when did it start" is the first question any field
  // report has to answer; row liveness itself still follows the adapter's own watch tick.
  onRegister: (sessionId, info) => {
    console.log(`${LOG_PREFIX} claude-mod registered ${sessionId} pid=${info.peerPid} version=${info.claudeVersion} surface=${info.surface} interactive=${info.isInteractive}`);
  },
  // A tab opened before its terminal's mod registered -- a new session, or every tab after a broker
  // restart -- is re-attached through the adapter, which now answers it with a seat in the sync.
  // Its sockets stay open; only the connection under them changes.
  upgradeSeats: (hubId) => {
    void hub.reattachUpgradedSeats('claude', hubId, isClaudeModSeat).catch((error: unknown) => {
      console.warn(`${LOG_PREFIX} claude-mod seat upgrade failed: ${String((error as Error)?.message ?? error).slice(0, 160)}`);
    });
  },
  log: {
    warn: (message) => console.warn(`${LOG_PREFIX} claude-mod ${message}`),
    info: (message) => console.log(`${LOG_PREFIX} claude-mod ${message}`),
  },
  // Each interactive terminal's own delivery directory, carried on its register reply.
  sessionOutbox,
});
/** Whether a Claude connection is a seat in a mod sync: one that can draw the mod's cards. */
function isClaudeModSeat(conn: SessionConnection): boolean {
  return typeof (conn as { ingestRequest?: unknown }).ingestRequest === 'function';
}

/**
 * One mod event that the broker can only route from here: the pid behind a registration stopped
 * being provable, once per session.
 *
 * The registry raises it exactly once, and the mod's row goes Observe on its own. What the person
 * needs is the reason, because Observe with no explanation reads as cosyncing having forgotten a
 * terminal that is still open in front of them. It shares `sync-degraded` with the unknown-row
 * case rather than inventing an inbox kind for one sentence.
 */
async function noteClaudeModEvent(event: { sessionId: string; kind: string }): Promise<void> {
  if (event.kind !== 'attention.pid-dead') return;
  const hubId = claudeModService.hubIdFor(event.sessionId) ?? event.sessionId;
  const info = latestSessionInfoByKey.get(latestSessionKey('claude', hubId))
    ?? latestSessionInfoByKey.get(latestSessionKey('claude', event.sessionId));
  const sessionId = info?.id ?? hubId;
  try {
    await attentionService.upsertEvent({
      dedupeKey: `sync-degraded:claude:${sessionId}:mod-pid-dead`,
      kind: 'sync-degraded',
      state: 'active',
      severity: 'maintenance',
      agent: 'claude',
      sessionId,
      ...(info?.title ? { sessionTitle: info.title } : {}),
      title: 'The terminal behind a synced Claude session has closed',
      summary: 'The cosyncing mod in that terminal is no longer running, so the session is mirrored '
        + 'read-only. Opening Claude in it again resumes the sync on its own.',
      action: { kind: 'open-session', tool: 'claude', sessionId },
    });
  } catch (error) {
    console.warn(`${LOG_PREFIX} claude-mod attention event failed: ${String((error as Error)?.message ?? error).slice(0, 160)}`);
  }
}

async function startClaudeModSocket(): Promise<void> {
  if (!CLAUDE_MOD_ENABLED) return;
  if (process.platform === 'win32') return; // Native Windows keeps Take over; the pipe path is unmeasured.
  try {
    await claudeModService.start();
  } catch (error) {
    // A socket we could not create costs the feature and not the broker: no true sync means
    // Observe plus Take over, which is the fail-open shape the spec asks for.
    console.warn(`${LOG_PREFIX} claude-mod socket unavailable, true sync off: ${String((error as Error)?.message ?? error).slice(0, 200)}`);
  }
}

function rememberLatestSessionInfo(info: SessionInfo): void {
  const keys = [
    latestSessionKey(info.tool, info.id),
    ...(info.nativeId ? [latestSessionKey(info.tool, info.nativeId)] : []),
  ];
  for (const key of keys) latestSessionInfoByKey.set(key, structuredClone(info));
  while (latestSessionInfoByKey.size > MAX_LATEST_SESSION_INFO) {
    const oldest = latestSessionInfoByKey.keys().next().value;
    if (!oldest) break;
    latestSessionInfoByKey.delete(oldest);
  }
}

function cachedSessionInfoForMutation(info: SessionInfo): SessionInfo[] {
  const candidates = [
    latestSessionInfoByKey.get(latestSessionKey(info.tool, info.nativeId || info.id)),
    latestSessionInfoByKey.get(latestSessionKey(info.tool, info.id)),
  ];
  return candidates.filter((candidate): candidate is SessionInfo => Boolean(candidate));
}

const sessionInfoWatchers = registry.list().map((backend) =>
  backend.watchSessionInfo?.((info, startedAt) => {
    (info as any)[watcherObservationStartedAt] = startedAt ?? performance.now();
    // Never journal or reconcile the raw inferred snapshot directly: the qualified publication
    // boundary native-qualifies it first, updates bounded caches only after admission, and
    // serializes/coalesces the Hub refresh per native incarnation identity.
    rosterPublication.submitWatcherSnapshot(info);
  }),
).filter(Boolean);
void sessionInfoWatchers;

/** A session id matching the Pi adapter's encoding: base64url of the canonical session-file path.
 *  `realpathSync(resolve(...))` collapses both ordinary spelling drift and symlinked session roots so
 *  the extension-reported path and disk discovery produce ONE row. Missing files fall back to
 *  `resolve()` because a bridge may hello before the JSONL is materialized. */
function canonicalPiSessionFile(sessionFile: string): string {
  const resolved = resolve(sessionFile);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}
const bridgeId = (sessionFile: string): string => Buffer.from(canonicalPiSessionFile(sessionFile), 'utf8').toString('base64url');

/** Per-tool bridge id tracking: remembered session files plus symlink-spelling aliases, so an early
 *  hello re-keys to the canonical session id once the JSONL exists. One tracker per bridge family —
 *  omp and pi session roots are disjoint, so the path-derived ids cannot collide across tools (C9). */
function createBridgeIdTracker(tool: 'pi' | 'omp', bridge: PiBridgeRegistry) {
  const files = new Map<string, string>();
  const aliases = new Map<string, string>();
  const resolveAlias = (id: string): string => {
    let cur = id;
    const seen = new Set<string>();
    while (aliases.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = aliases.get(cur)!;
    }
    return cur;
  };
  const canonicalize = (id: string): string => {
    const current = resolveAlias(id);
    const sessionFile = files.get(current);
    if (!sessionFile) return current;
    const canonical = bridgeId(sessionFile);
    if (canonical === current) return current;
    const conn = bridge.rekey(current, canonical);
    if (!conn) return current;
    files.delete(current);
    files.set(canonical, sessionFile);
    aliases.set(current, canonical);
    hub.rekey(tool, current, canonical);
    return canonical;
  };
  return {
    remember: (id: string, sessionFile: string): void => { files.set(id, sessionFile); },
    canonicalize,
    canonicalizeAll: (): void => { for (const id of [...files.keys()]) canonicalize(id); },
  };
}
const piBridgeIds = createBridgeIdTracker('pi', piBridge);
const ompBridgeIds = createBridgeIdTracker('omp', ompBridge);

/** A create directory this broker cannot open as written. Answered 400. */
class InvalidCreateDirectoryError extends Error {
  override readonly name = 'InvalidCreateDirectoryError';
}

function normalizeCreateDirectory(input: unknown): string {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) return os.homedir();
  if (raw.includes('\0')) throw new InvalidCreateDirectoryError('directory contains a NUL byte');
  if (process.platform !== 'win32') {
    // A Windows process (an OpenCode serve reached from WSL) reports this distro's folders as
    // `\\wsl.localhost\<distro>\…`. POSIX would resolve that under home as a relative name.
    const distro = wslDistroName();
    const shared = distro ? posixPathFromWslShare(raw, distro) : undefined;
    if (shared) return resolve(shared);
    if (isWindowsAbsolutePath(raw)) {
      throw new InvalidCreateDirectoryError(distro
        ? `directory '${raw}' is a Windows path; this server runs in WSL (${distro}) and opens its Linux paths, such as /mnt/c/… for drive C:`
        : `directory '${raw}' is a Windows path; this server opens ${process.platform === 'darwin' ? 'macOS' : 'Linux'} paths`);
    }
  }
  const expanded = raw === '~'
    ? os.homedir()
    : /^~[\\/]/.test(raw)
      ? resolve(os.homedir(), raw.slice(2))
      : raw;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(os.homedir(), expanded);
}

function normalizeModelSelection(value: unknown): ModelSelection | undefined {
  if (value == null) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('model must be an object');
  }
  const raw = value as Record<string, unknown>;
  const providerID =
    typeof raw.providerID === 'string' ? raw.providerID.trim() : '';
  const modelID = typeof raw.modelID === 'string' ? raw.modelID.trim() : '';
  if (!providerID || !modelID) {
    throw new Error('model.providerID and model.modelID are required');
  }
  if (
    providerID.length > 256 ||
    modelID.length > 256 ||
    (typeof raw.variant === 'string' && raw.variant.length > 256) ||
    (typeof raw.reasoningEffort === 'string' &&
      raw.reasoningEffort.length > 64) ||
    (typeof raw.serviceTier === 'string' && raw.serviceTier.length > 64)
  ) {
    throw new Error('model identity is too long');
  }
  const variant =
    typeof raw.variant === 'string' && raw.variant.trim()
      ? raw.variant.trim()
      : undefined;
  const reasoningEffort =
    typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()
      ? raw.reasoningEffort.trim()
      : undefined;
  const serviceTier =
    typeof raw.serviceTier === 'string' && raw.serviceTier.trim()
      ? raw.serviceTier.trim()
      : undefined;
  return {
    providerID,
    modelID,
    ...(variant ? { variant } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(serviceTier ? { serviceTier } : {}),
  };
}

const MAX_CREATION_MODEL_OPTIONS = 2048;
const MAX_CREATION_MODE_OPTIONS = 128;

class ModelCatalogUnavailableError extends Error {
  override readonly name = 'ModelCatalogUnavailableError';
}

class ModeCatalogUnavailableError extends Error {
  override readonly name = 'ModeCatalogUnavailableError';
}

async function modeCatalogForCreation(backend: {
  listModes?: () => Promise<ModeOption[]>;
}): Promise<ModeOption[]> {
  if (!backend.listModes) throw new ModeCatalogUnavailableError('this tool does not expose creation modes');
  try {
    const unique = new Map<string, ModeOption>();
    for (const mode of (await backend.listModes()).slice(0, MAX_CREATION_MODE_OPTIONS)) {
      if (!mode?.value || !mode?.label || !/^[A-Za-z0-9._:-]{1,120}$/u.test(mode.value)) continue;
      if (!unique.has(mode.value)) unique.set(mode.value, mode);
    }
    return [...unique.values()];
  } catch (error) {
    throw new ModeCatalogUnavailableError(error instanceof Error ? error.message : String(error));
  }
}

async function requireSupportedCreationMode(
  backend: { listModes?: () => Promise<ModeOption[]> },
  mode: string | undefined,
): Promise<void> {
  if (!mode) return;
  if (!(await modeCatalogForCreation(backend)).some((candidate) => candidate.value === mode)) {
    const error = new Error(`selected permission mode '${mode}' is no longer available`);
    error.name = 'PermissionModeUnsupportedError';
    throw error;
  }
}

function boundedModelCatalog(models: readonly ModelOption[]): ModelOption[] {
  const unique = new Map<string, ModelOption>();
  for (const model of models.slice(0, MAX_CREATION_MODEL_OPTIONS)) {
    if (!model?.providerID || !model?.modelID || !model?.label) continue;
    const key = `${model.providerID}\0${model.modelID}\0${model.variant ?? ''}`;
    if (!unique.has(key)) unique.set(key, model);
  }
  return [...unique.values()];
}

function modelSelectionSupported(
  selection: ModelSelection,
  models: readonly ModelOption[],
): boolean {
  const option = models.find(
    (candidate) =>
      candidate.providerID === selection.providerID &&
      candidate.modelID === selection.modelID &&
      candidate.variant === selection.variant,
  );
  if (!option || !modelOffersServiceTier(option, selection.serviceTier)) return false;
  if (!selection.reasoningEffort) return true;
  return (
    option.reasoningEfforts?.some(
      (effort) => effort.effort === selection.reasoningEffort,
    ) ?? false
  );
}

async function modelCatalogForCreation(
  backend: {
    listModels?: () => Promise<ModelOption[]>;
  },
): Promise<ModelOption[]> {
  if (!backend.listModels) {
    throw new ModelCatalogUnavailableError(
      'this tool does not expose a model catalog',
    );
  }
  try {
    return boundedModelCatalog(await backend.listModels());
  } catch (error) {
    throw new ModelCatalogUnavailableError(
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function requireSupportedModelSelection(
  backend: {
    listModels?: () => Promise<ModelOption[]>;
  },
  selection: ModelSelection | undefined,
): Promise<void> {
  if (!selection) return;
  const models = await modelCatalogForCreation(backend);
  if (!modelSelectionSupported(selection, models)) {
    const error = new Error(
      `selected model '${selection.providerID}/${selection.modelID}' is no longer available`,
    );
    error.name = 'ModelSelectionUnsupportedError';
    throw error;
  }
}

async function prepareBackendSessionCreation(backend: {
  id: string;
  displayName: string;
  prepareCreateSession?: () => Promise<void>;
  canCreateSession?: () => Promise<boolean> | boolean;
}): Promise<void> {
  await backend.prepareCreateSession?.();
  // After the adapter's own preparation, whose refusal is the more specific one where it has one.
  if (await registry.probeNativeInstalled(backend.id) === false) {
    throw new SessionCreateTemporarilyUnavailableError(
      `${backend.displayName} is not installed, or is not visible to ${PRODUCT_IDENTITY.productName}, so a new `
        + 'session cannot be created from the app. Run `cosyncing doctor` for setup guidance.',
      `${backend.id}-binary-missing`,
    );
  }
  if (typeof backend.canCreateSession === 'function'
      && !(await Promise.resolve(backend.canCreateSession()).catch(() => false))) {
    throw new SessionCreateTemporarilyUnavailableError(
      `${backend.displayName} is temporarily unavailable for session creation. Run \`cosyncing doctor\` for setup guidance.`,
      `${backend.id}-create-readiness-unavailable`,
    );
  }
}

function normalizeCreateSessionOptions(body: any): {
  directory: string;
  title?: string;
  model?: ModelSelection;
  permissionMode?: string;
} {
  const title = typeof body?.title === 'string' ? body.title.trim() : '';
  const model = normalizeModelSelection(body?.model);
  const permissionMode = typeof body?.permissionMode === 'string' ? body.permissionMode.trim() : '';
  return {
    directory: normalizeCreateDirectory(body?.directory),
    ...(title ? { title } : {}),
    ...(model ? { model } : {}),
    ...(permissionMode ? { permissionMode } : {}),
  };
}

const metadataErrorLogAt = new Map<string, number>([['create', 0], ['mutate', 0]]);

const METADATA_ERROR_THROTTLE_MS = 5000;
let metadataBroadcastErrorAt = 0;

function safeRecordMetadata(label: 'create' | 'mutate', work: () => boolean): boolean {
  try {
    return work();
  } catch (err) {
    const now = Date.now();
    const last = metadataErrorLogAt.get(label) ?? 0;
    if (now - last < METADATA_ERROR_THROTTLE_MS) return false;
    metadataErrorLogAt.set(label, now);
    console.error(`${LOG_PREFIX} metadata persistence failed (${label}): ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

function clearDivergenceOnSharedRejoin(info: SessionInfo): boolean {
  return safeRecordMetadata('mutate', () => {
    return sessionMetadata.clearPrivateMutationEvidenceOnSharedRejoin(info);
  });
}

function retainAcceptedSessionTitle(info: SessionInfo, observationEpoch: number, startedAt?: number): SessionInfo {
  const key = latestSessionKey(info.tool, info.id);
  const accepted = acceptedSessionTitles.get(key);
  const knownInfo = latestSessionInfoByKey.get(key) ?? hub.getConn(info.tool, info.id)?.conn.info;
  const known = knownInfo?.title;
  if (info.updatedAt === undefined && knownInfo?.updatedAt !== undefined) info = { ...info, updatedAt: knownInfo.updatedAt };
  if (accepted && (startedAt === undefined ? observationEpoch < accepted.epoch : startedAt < accepted.acceptedAt)) {
    return { ...info, title: accepted.title ?? known ?? info.title, titlePending: accepted.pending || undefined };
  }
  if (info.titlePending && known !== undefined) return { ...info, title: known };
  if (accepted && !info.titlePending) {
    if (accepted.title !== info.title) {
      accepted.epoch = ++titleMutationEpoch;
      accepted.acceptedAt = startedAt ?? performance.now();
    }
    accepted.title = info.title;
    accepted.pending = false;
  }
  return info;
}

function qualifyNativeSessionInfo(info: SessionInfo): SessionInfo {
  const startedAt = (info as any)[watcherObservationStartedAt];
  const epoch = (info as any)[titleObservationEpoch];
  return typeof startedAt === 'number' ? retainAcceptedSessionTitle(info, Infinity, startedAt)
    : typeof epoch === 'number' ? retainAcceptedSessionTitle(info, epoch) : info;
}

function decorateSession(info: SessionInfo): SessionInfo {
  info = qualifyNativeSessionInfo(info);
  clearDivergenceOnSharedRejoin(info);
  pins.observe([info]);
  return sessionVisibility.apply(sessionMetadata.apply({ ...info, machine: MACHINE }));
}

/**
 * Refresh presence at the mutation boundary from the broker's latest watcher/roster snapshot only.
 * This path is deliberately synchronous: normal prompt completion must not start a rollout scan or
 * wait on presence I/O. Only explicit cached presence is overlaid, so stale/unknown data can
 * under-claim divergence but never invent private ownership.
 */
function freshestMutationInfo(mc: ManagedConn): SessionInfo {
  const base = mc.conn.info;
  return overlayFreshTerminalPresence(base, cachedSessionInfoForMutation(base));
}

function recordAndBroadcastAppMutation(info: SessionInfo): void {
  const changed = safeRecordMetadata('mutate', () => {
    return sessionMetadata.recordAppMutation(info);
  });
  if (!changed) return;
  const predicate = (observed: SessionInfo): boolean =>
    observed.tool === info.tool && (observed.id === info.id || (!!info.nativeId && observed.nativeId === info.nativeId));
  try {
    hub.broadcastSessionWhere(predicate, decorateSession);
  } catch (err) {
    const now = Date.now();
    if (now - metadataBroadcastErrorAt < METADATA_ERROR_THROTTLE_MS) return;
    metadataBroadcastErrorAt = now;
    console.warn(`${LOG_PREFIX} session broadcast failed after app mutation: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function recordAndBroadcastManagedAppMutation(mc: ManagedConn): void {
  recordAndBroadcastAppMutation(freshestMutationInfo(mc));
}

// Roster discovery cache + single-flight: N concurrent /api/sessions polls (one per open tab, every
// 6s) share ONE full-disk discovery instead of each starting their own. The cached array is never
// mutated — /api/sessions copies each row before overlaying live state.
const rosterSweeps = new RosterSweepCache<SessionInfo>({
  ttlMs: ROSTER_TTL_MS,
  staleServeMaxMs: ROSTER_STALE_SERVE_MAX_MS,
  coldPartialMs: ROSTER_COLD_PARTIAL_MS,
  now: attentionClock.now,
});
type RosterRepresentation = {
  revision: number;
  etag: string;
  /** Whether the cached body is the whole roster; see the 304 guard. */
  complete: boolean;
  expiresAt?: number;
  data: { machine: string; machineId: string; generatedAt: number; revision: number; sessions: SessionInfo[] };
};
const rosterRepresentations = new Map<string, RosterRepresentation>();
const rosterSafetyReconciledAt = new Map<string, number>();

function rosterWindowKey(raw: string | null): string {
  const milliseconds = parseSessionWindowMs(raw);
  return milliseconds === undefined ? 'all' : `${milliseconds}ms`;
}

/** Age known rows locally; a wall-clock cutoff is not a reason to read native stores. */
function ageRosterWindow(windowMs: number | undefined, now: number): void {
  if (windowMs === undefined) return;
  const store = rosterRevisionForWindow(windowMs);
  const current = store.snapshot();
  const included = filterSessionsByWindow(current, windowMs, now, pins.includes);
  // Filtering only removes rows. An unchanged window needs no journal clones
  // or field comparisons on each long-poll heartbeat or live publication.
  if (included.length !== current.length) store.reconcile(included, MACHINE);
  const expiresAt = sessionWindowRepresentationExpiry(included, windowMs, pins.includes);
  if (expiresAt === undefined) rosterWindowExpiresAt.delete(windowMs);
  else rosterWindowExpiresAt.set(windowMs, expiresAt);
}

const rosterPollClients = new Map<number | undefined, number>();
let rosterRefreshTimer: ReturnType<typeof setTimeout> | undefined;
let rosterRefreshInflight: Promise<void> | undefined;
let rosterRefreshDue: number | undefined;

function scheduleRosterRefresh(): void {
  clearTimeout(rosterRefreshTimer);
  rosterRefreshTimer = undefined;
  if (rosterPollClients.size === 0 || rosterRefreshInflight) return;
  const now = attentionClock.now();
  // Also recover from a backwards wall-clock correction.
  rosterRefreshDue = Math.min(rosterRefreshDue ?? now + ROSTER_REFRESH_MS, now + ROSTER_REFRESH_MS);
  rosterRefreshTimer = setTimeout(() => { void refreshPollingRosters(); }, Math.max(0, rosterRefreshDue - now));
  rosterRefreshTimer.unref?.();
}

/** One bounded seven-day discovery for all connected feeds. Returned native
 * status reaches every feed within 15 s (configurable) plus bounded discovery
 * time; a change missed in flight can also wait that sweep's remaining time.
 * Rows absent from this recent reading have no removal authority in wider
 * journals: their full reconciliation remains on the five-minute safety limit.
 * Failed/abandoned reads cannot promise freshness. No idle-client sweeps. */
function refreshPollingRosters(): Promise<void> {
  if (rosterRefreshInflight) return rosterRefreshInflight;
  if (rosterPollClients.size === 0) return Promise.resolve();
  clearTimeout(rosterRefreshTimer);
  const recentWindow = ROSTER_RECENT_WINDOW_MS;
  rosterRefreshInflight = (async () => {
    // Forced: a fresh-looking reading can predate this cadence tick by most of
    // a TTL, which would double the freshness bound above.
    const roster = await discoverLocalRoster(true, recentWindow, attentionClock.now());
    const now = attentionClock.now();
    // Only equal/narrower views have removal authority. A bounded reading
    // must never erase an all-time archive or postpone its full reconciliation.
    for (const windowMs of rosterPollClients.keys()) {
      if (windowMs === recentWindow) continue;
      const store = rosterRevisionForWindow(windowMs);
      const rows = filterSessionsByWindow(roster.rows, windowMs, now, pins.includes);
      const key = windowMs === undefined ? 'all' : String(windowMs);
      if (windowMs !== undefined && windowMs < recentWindow) {
        store.reconcile(rows, MACHINE, { withheldTools: withheldBackends(roster.coverage) });
        rosterSafetyReconciledAt.set(key, now);
      } else {
        for (const row of rows) store.observe(row, MACHINE);
        const cached = rosterSweeps.snapshot(key);
        // Keep the broader cached reading in step with recent publications,
        // without extending its age or claiming archive removal authority.
        if (cached) rosterSweeps.publish(key, { rows: store.snapshot(), coverage: cached.coverage }, cached.at);
      }
      ageRosterWindow(windowMs, now);
    }
  })().catch((error: unknown) => {
    console.warn(`${LOG_PREFIX} roster feed refresh failed: ${String(error)}`);
  }).finally(() => {
    rosterRefreshInflight = undefined;
    // Space completed sweeps, so a slow store never creates back-to-back scans.
    rosterRefreshDue = attentionClock.now() + ROSTER_REFRESH_MS;
    scheduleRosterRefresh();
  });
  return rosterRefreshInflight;
}

function connectRosterPoll(windowMs: number | undefined): () => void {
  rosterPollClients.set(windowMs, (rosterPollClients.get(windowMs) ?? 0) + 1);
  scheduleRosterRefresh();
  return () => {
    const remaining = (rosterPollClients.get(windowMs) ?? 1) - 1;
    if (remaining === 0) rosterPollClients.delete(windowMs);
    else rosterPollClients.set(windowMs, remaining);
    scheduleRosterRefresh();
  };
}

function safetyReconcileRoster(windowMs: number | undefined, now: number): Promise<void> {
  const key = windowMs === undefined ? 'all' : String(windowMs);
  const reconciledAt = rosterSafetyReconciledAt.get(key);
  if (reconciledAt !== undefined && now - reconciledAt < ROSTER_SAFETY_RECONCILE_MS) return Promise.resolve();
  rosterSafetyReconciledAt.set(key, now);
  // Full removal authority belongs to this window's rate-limited safety read,
  // including for zero-wait clients that have not fetched an initial snapshot.
  return discoverLocalSessions(false, windowMs, now).then(() => {});
}

attentionClock.onMove(() => {
  for (const windowMs of rosterPollClients.keys()) ageRosterWindow(windowMs, attentionClock.now());
  scheduleRosterRefresh();
});

/** A sweep slower than this logs which leg the time went to. Above a couple of
 *  seconds the roster is visibly late and every other request is queued behind
 *  it, so the breakdown is worth a line; below it the sweep is unremarkable and
 *  logging each one would only train the reader to skip them. */
const ROSTER_SLOW_SWEEP_LOG_MS = 2000;

/** Start one whole-roster sweep and resolve with its rows and their coverage. */
function startRosterSweep(
  key: string,
  windowMs: number | undefined,
  now: number,
): Promise<RosterSweepAnswer<SessionInfo>> {
  const titleEpoch = titleMutationEpoch;
  // Per-leg WALL-CLOCK, with the overlap that produced it. Not the leg's own
  // cost: six legs share this event loop, so a starved leg reports the sweep's
  // duration. `x6` on a line means five other legs were running inside it, and
  // the number says nothing about that adapter on its own; `x1` means the leg
  // had the loop to itself and the number IS its cost. Without this the log
  // blamed reasonix and cline for a sweep in which they were merely last, and
  // showed `opencode=4525ms/2r` beside `omp=130ms/149r`.
  const legs: {
    id: string; ms: number; peak: number; rows: number; abandoned: boolean; failed: boolean;
  }[] = [];
  const sweepStartedAt = Date.now();
  // Seeds are compared with published snapshots, so they use the cache's clock.
  const seededAt = attentionClock.now();
  return registry
    .discoverAll({
      ...(windowMs === undefined ? {} : { updatedAfter: now - windowMs }),
      sweepBudgetMs: ROSTER_SWEEP_BUDGET_MS,
      // The same key `rosterSweeps` uses, so the registry's abandoned-leg
      // memory is partitioned exactly like the cache it feeds. Without it one
      // memory served every window and the last sweep to finish won, whatever
      // question it had answered.
      scopeKey: key,
      onWork: (work) => {
        if (work.kind === 'leg-elapsed') {
          legs.push({
            id: work.backendId,
            ms: work.elapsedMs,
            peak: work.concurrentPeak,
            rows: work.rows,
            abandoned: work.abandoned,
            // A leg that THREW is not a leg that overran, and the breakdown is
            // where a reader looks first. Without this the only trace of a
            // failed leg was a separate `console.warn`, and the sweep line said
            // it produced its carried rows normally.
            failed: work.failed,
          });
        }
      },
      // Republish the served snapshot one LEG at a time, so a fast adapter is
      // not held behind a slow one. The sweep answers only when its last leg
      // finishes: `omp=153ms/209r` sat unpublished
      // inside a 22641ms sweep because `reasonix=22631ms` was still running. A
      // terminal-started session has no live owner to push it, so for those 22
      // seconds it did not exist as far as the roster was concerned — long
      // enough for a short OMP run to finish before a client could attach.
      //
      // Only ever a REPLACEMENT of the rows for the backend that just settled,
      // and only when a snapshot already exists. `at` is deliberately NOT
      // advanced: this makes the served rows fresher without making the cache
      // look complete, so the TTL still expires on the last FULL sweep and the
      // authoritative write below is unaffected.
      //
      // The registry publishes here only for a leg that COMPLETED, which is what
      // makes replacing sound. An abandoned or failed leg reports carried rows,
      // which restate what an earlier sweep of this same window already knew;
      // merging those in could only reinstate rows a later sweep deleted. Those
      // legs publish nothing and the rows already here stand, which is what the
      // carry is trying to say anyway.
      //
      // Partitioned on `tool`, which `discoverAll` guarantees equals the
      // backend id — a row filed under another tool is withheld there.
      //
      // A cold window SEEDS from the first leg to finish rather than skipping,
      // which is what gives `ROSTER_COLD_PARTIAL_MS` something to answer with: a
      // 60ms OMP leg is no longer held behind a 40s sweep on the one request
      // that matters most -- a fresh client looking for a session that may
      // already have ended. See `RosterSweepCache.seedLeg` for why the seeded
      // snapshot keeps the SWEEP's start time rather than the leg's.
      onLegRows: (backendId, rows) => {
        for (const info of rows) sessionMetadata.observeNative(info);
        const observed = rows.map((info) => ({ ...info, [titleObservationEpoch]: titleEpoch }));
        if (windowMs === undefined && pins.tools.has(backendId)) {
          pins.observe(observed, { allTool: backendId });
          // A bounded ETag can still include a pin this leg found missing.
          rosterRepresentations.clear();
        }
        rosterSweeps.seedLeg(key, seededAt, (existing) => mergeLegRows(existing, backendId, observed));
      },
    })
    .then((sessions) => {
      const sweepMs = Date.now() - sweepStartedAt;
      if (sweepMs >= ROSTER_SLOW_SWEEP_LOG_MS && legs.length > 0) {
        const breakdown = legs
          .slice()
          .sort((a, b) => b.ms - a.ms)
          .map((leg) => `${leg.id}=${leg.ms}ms/${leg.rows}r/x${leg.peak}`
            + (leg.abandoned ? '/ABANDONED' : '') + (leg.failed ? '/FAILED' : ''))
          .join(' ');
        console.warn(
          `${LOG_PREFIX} roster sweep (window=${key}) took ${sweepMs}ms for ${sessions.length} session(s): ${breakdown}`,
        );
      }
      return sessions;
    })
    .then((sessions) => {
      rosterSafetyReconciledAt.set(key, attentionClock.now());
      // A finished sweep is not automatically a COMPLETE one. A leg that
      // overran its budget or threw did not read its adapter, and what it
      // returns is `carryLastGood` -- the rows of an EARLIER sweep of this same
      // window, restated. The installed candidate showed the extreme of that:
      // Cline abandoned at its 15s budget contributed zero rows to a sweep that
      // otherwise looked entirely successful, so the roster was missing an agent
      // it had registered and could create.
      //
      // Row count does not rescue such a leg, and treating it as authoritative
      // because the carry was non-empty is worse than the empty case rather than
      // better. The carry is a snapshot of the last sweep that DID read the
      // adapter, so it cannot mention anything that appeared since -- a session
      // the journal already knows about from a live owner, or from this same
      // adapter's own earlier leg, is simply absent from it. Reconciling against
      // that absence retires a row that exists, and the client is told a live
      // session was deleted. Every abandoned or failed leg is therefore
      // unconfirmed, whatever it returned.
      const withheld = unconfirmedBackends(legs);
      for (const info of sessions) if (!withheld.includes(info.tool)) sessionMetadata.observeNative(info);
      if (withheld.length > 0) {
        console.warn(
          `${LOG_PREFIX} roster sweep (window=${key}) cannot speak for ${withheld.join(', ')}: `
          + 'abandoned or failed, so any rows they contributed are a carry rather than a reading.',
        );
      }
      return {
        rows: sessions.map((info) => ({ ...info,
          [titleObservationEpoch]: withheld.includes(info.tool) ? 0 : titleEpoch,
        })),
        coverage: withheld.length === 0
          ? ROSTER_COVERAGE_COMPLETE
          : { kind: 'incomplete' as const, withheld },
      };
    });
}

/** Shared discovery with stale-while-revalidate and bounded cold answers.
 * Recent windows share seven days of native discovery. Any window can reuse a
 * settled covering read, and an ordinary read can join a running one, but
 * never a narrower one's carry. Each view still reconciles its own filtered
 * journal and receives its own correction after an early answer. Forced reads
 * await a sweep of their own range, joining only one already running for it. */
function discoverAllCached(
  force = false,
  windowMs?: number,
  now = attentionClock.now(),
  allowSweeping = true,
): Promise<RosterSweepAnswer<SessionInfo>> {
  const scope = windowMs === undefined ? undefined : Math.max(ROSTER_RECENT_WINDOW_MS, windowMs);
  const key = scope === undefined ? 'all' : String(scope);
  return rosterSweeps.read({
    key,
    consumerKey: windowMs === undefined ? 'all' : String(windowMs),
    covers: (candidate) => candidate === 'all' || (scope !== undefined && Number(candidate) >= scope),
    force,
    now,
    allowSweeping,
    startSweep: () => startRosterSweep(key, scope, now),
    // An answer served ahead of a sweep is not self-correcting, and assuming it
    // was is what made both early answers unsafe. The sweep's own cache write is
    // invisible to a client: `/api/sessions` answers 304 while the roster
    // REVISION is unchanged, and nothing advanced the revision, because the only
    // thing that reconciles the journal is a caller passing through
    // `discoverLocalSessions` -- which the 304 returns above without reaching.
    // So the client held what it was given until an unrelated mutation moved the
    // revision, or until the 5-minute safety reconcile -- which the completed
    // sweep had itself just deferred by stamping `rosterSafetyReconciledAt`.
    //
    // This covers the ORDINARY stale-while-revalidate answer as well as the cold
    // partial. A reconnect served stale rows is the common case, not the exotic
    // one, and a session that appeared on disk with no live owner to announce it
    // is exactly what a sweep is for.
    //
    // Put the sweep's rows through the same path a request takes. It hits the
    // cache the sweep has just filled (no second sweep), reconciles the journal,
    // and the revision moves -- so the next poll is a 200 carrying the rest.
    onServedAheadOfSweep: (sweep) => {
      void sweep
        .then(() => discoverLocalSessions(false, windowMs))
        .catch((error: unknown) => {
          console.warn(
            `${LOG_PREFIX} roster sweep (window=${key}) could not be reconciled after an early answer was served: ${String(error)}`,
          );
        });
    },
    onDetachedFailure: (error) => {
      console.warn(`${LOG_PREFIX} roster sweep (window=${key}) failed while cached rows were served: ${String(error)}`);
    },
  });
}

/** The id a session is listed under. An app can hold another one: from before a rewound Codex
 *  thread's files were listed as one session. A connection opened with that id would be ended as
 *  superseded by the listed session at the next roster sweep. */
function listedSessionId(tool: string, id: string): string {
  try {
    return registry.get(tool)?.listedSessionId?.(id) ?? id;
  } catch {
    return id; // the request itself reports what is wrong with it
  }
}

/** A session route with the id its session is listed under. Artifact routes keep theirs: an artifact
 *  is stored and signed under the id its session had when it was made. */
function listedSessionPath(path: string): string {
  const route = /^\/api\/sessions\/([^/]+)\/([^/]+)(\/(?!artifact\/).*)$/.exec(path);
  if (!route) return path;
  try {
    const id = decodeURIComponent(route[2]!);
    const listed = listedSessionId(decodeURIComponent(route[1]!), id);
    return listed === id ? path : `/api/sessions/${route[1]}/${encodeURIComponent(listed)}${route[3]}`;
  } catch {
    return path;
  }
}

async function discoverSession(tool: string, id: string): Promise<SessionInfo | undefined> {
  const live = hub.getConn(tool, id)?.conn.info;
  if (live) return live;
  const backend = registry.get(tool);
  if (!backend || !(await backend.isAvailable().catch(() => false))) return undefined;
  return (await backend.discoverSessions().catch(() => [])).find((s) => s.id === id);
}

/**
 * The decorated local roster, WITHOUT its coverage.
 *
 * Almost every caller wants the rows and nothing else; only `/api/sessions` has
 * to tell a client whether they are the whole roster, and it calls
 * `discoverLocalRoster` for that.
 */
async function discoverLocalSessions(
  force = false,
  windowMs?: number,
  now = attentionClock.now(),
): Promise<SessionInfo[]> {
  return (await discoverLocalRoster(force, windowMs, now)).rows;
}

async function discoverLocalRoster(
  force = false,
  windowMs?: number,
  now = attentionClock.now(),
  allowSweeping = true,
): Promise<RosterSweepAnswer<SessionInfo>> {
  const release = retainRosterWindow(windowMs);
  try {
    return await discoverLocalRosterRetained(force, windowMs, now, allowSweeping);
  } finally { release(); }
}

// A separate registry reads only the agents with cold pins, with the usual
// validation and yields between legs, outside the roster request's sweep.
function loadPinnedSessions(lookups: Map<string, symbol>): void {
  if (!lookups.size) return;
  const reader = new AgentRegistry();
  for (const tool of lookups.keys()) {
    const backend = registry.get(tool);
    if (backend) reader.register(backend);
  }
  const epoch = titleMutationEpoch;
  void reader.discoverAll({
    sweepBudgetMs: ROSTER_SWEEP_BUDGET_MS,
    onLegRows: (tool, rows) => {
      for (const row of pins.observe([...rows], { lookup: lookups.get(tool)! })) {
        rosterPublication.submitWatcherSnapshot(retainAcceptedSessionTitle(row, epoch));
      }
    },
  }).catch((error: unknown) => {
    console.warn(`${LOG_PREFIX} could not resolve pinned sessions: ${String(error)}`);
  });
}

async function discoverLocalRosterRetained(
  force: boolean, windowMs: number | undefined, now: number, allowSweeping: boolean,
): Promise<RosterSweepAnswer<SessionInfo>> {
  piBridgeIds.canonicalizeAll();
  ompBridgeIds.canonicalizeAll();
  const swept = await discoverAllCached(force, windowMs, now, allowSweeping);
  if (pins.tools.size) {
    const candidates = swept.rows.filter((row) => pins.tools.has(row.tool));
    pins.observe(candidates);
  }
  const sessions = filterSessionsByWindow(swept.rows.map((s) =>
    retainAcceptedSessionTitle({ ...s, machine: MACHINE },
      (s as any)[titleObservationEpoch] ?? 0)), windowMs, now, pins.includes);
  const withheldTools = withheldBackends(swept.coverage);
  // A native runtime may replace the adapter id while retaining one exact native identity (Claude
  // bridge continuation is the measured case). Retire every superseded Hub owner and remove its
  // journal row before the replacement can be owner-overlaid or published. This is capability-
  // generic and never consults title/cwd/content/time.
  //
  // Selection needs COMPLETE evidence, which is a stronger requirement than the journal's. The
  // journal only removes rows; this terminates a live connection, so a wrong answer costs a session
  // somebody is using. A mid-sweep snapshot is excluded outright -- an adapter nobody has reached
  // yet contributes its previous rows or none, and either way the row that superseded them may not
  // have landed. A settled sweep excludes just the legs it could not read: their carry predates the
  // replacement by construction, so the old incarnation would stand alone in its group, read as
  // unambiguous, and retire the newer owner that replaced it.
  if (swept.coverage.kind !== 'sweeping') {
    const canonicalReplacements = nativePublicationAuthority.reconcile(sessions, { withheldTools });
    const retiredOwners = await hub.retireSupersededOwners(canonicalReplacements);
    for (const retired of retiredOwners) {
      rosterRevision.remove(MACHINE, retired.tool, retired.id);
      for (const store of rosterWindowRevisions.values()) {
        store.remove(MACHINE, retired.tool, retired.id);
      }
      latestSessionInfoByKey.delete(latestSessionKey(retired.tool, retired.id));
    }
  }
  // Overlay the broker's LIVE view onto disk discovery: a session we currently own (a pinned Pi
  // bridge, or any attached session) reflects its true live attach mode and floats up as
  // 'working' while a turn runs — otherwise a live-bridged Pi shows idle/resume from disk alone.
  // Capability-driven (reads each owned connection's SessionInfo), never a per-tool branch.
  const byKey = new Map(sessions.map((s) => [`${s.tool}:${s.id}`, s]));
  // Every live connection publishes its own SessionInfo on each frame, so it has to carry the
  // lineage identity this sweep is about to journal, or a parent whose children appeared after it
  // was attached drops them out of its tree on every frame until the next sweep. Only rows this
  // sweep will journal: a mid-sweep snapshot is not reconciled, and a withheld leg is a carry.
  if (swept.coverage.kind !== 'sweeping') {
    const withheld = new Set(withheldTools);
    const discovered = (tool: string, id: string) => withheld.has(tool) ? undefined : byKey.get(`${tool}:${id}`);
    hub.adoptDiscoveredTitles(discovered);
    hub.adoptDiscoveredLineage(discovered);
  }
  // Reduce every live owner of a session to ONE authoritative owner BEFORE applying anything.
  // Otherwise a read-only Observe wrapper and a Drive wrapper both write, and Map iteration order
  // decides whether the roster ends up 'working' or 'idle' (R0b).
  for (const owner of authoritativeLiveOwners(hub.liveSnapshot()).values()) {
    const { info, status } = owner;
    const existing = byKey.get(`${info.tool}:${info.id}`);
    if (existing) {
      // Control-claim gating and single run-state authority live in overlayAuthoritativeOwner —
      // the SAME rule the watcher publication boundary applies (R0c.1), so discovery reconcile and
      // watcher publication cannot journal different rows for the same state (R0b rationale in the
      // helper's doc comment).
      overlayAuthoritativeOwner(existing, owner);
    } else {
      // Live but not (yet) on disk — surface it so a brand-new bridged session isn't missing.
      //
      // Dated from what the broker already discovered for the same identity, because an attach builds
      // its SessionInfo from the transcript and several adapters carry no timestamps on it at all.
      // Under a BOUNDED window that is not a cosmetic gap: windowed disk discovery has already dropped
      // the aged-out row, so this push is the only source of it, and it published a 24-day-old macOS
      // rollout as the single "last 7 days" session with no date on it whatsoever. Nothing is invented
      // when there is no record — a row the client cannot place on a timeline is left undated here and
      // excluded from every bounded view by `filterSessionsByWindow`, which is the honest answer and
      // the one the unbounded window still shows.
      const remembered = cachedSessionInfoForMutation(info).find(
        (candidate) => candidate.updatedAt !== undefined || candidate.createdAt !== undefined,
      );
      sessions.push({
        ...info,
        machine: MACHINE,
        status,
        ...(info.createdAt === undefined && remembered?.createdAt !== undefined
          ? { createdAt: remembered.createdAt }
          : {}),
        ...(info.updatedAt === undefined && remembered?.updatedAt !== undefined
          ? { updatedAt: remembered.updatedAt }
          : {}),
      });
    }
  }
  pins.observe(sessions);
  if (windowMs !== undefined && pins.tools.size) {
    loadPinnedSessions(pins.supplement(sessions, swept.coverage.kind !== 'sweeping'));
  }
  const decorated = sessionMetadata
    .applyAll(sessions.map((s) => ({ ...s, machine: MACHINE })))
    .map((session) => sessionVisibility.apply(hub.projectSessionInfo(session)));
  for (const session of decorated) rememberLatestSessionInfo(session);
  decorated.sort((a, b) => statusRank(a) - statusRank(b) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  // A sweep that is still RUNNING must not be journalled. `reconcile` treats its
  // argument as the whole truth and removes everything absent from it, so
  // journalling the legs that happen to have landed would publish a removal for
  // every row a slower leg is still on its way to reporting -- and then publish
  // it back moments later when the correction lands. Every connected client
  // would watch those sessions disappear and return, and nothing on the wire
  // would explain why.
  //
  // A sweep that SETTLED still reconciles even when an adapter contributed
  // nothing: that state can persist, and skipping it would mean a machine with
  // one permanently abandoned leg stopped removing deleted sessions altogether.
  // The row's absence is then the honest answer, and `complete: false` on the
  // wire is what tells the client not to read it as the whole roster.
  if (swept.coverage.kind !== 'sweeping') {
    // Removal authority is per ADAPTER. A settled sweep that lost one leg is
    // still the whole truth about every other adapter, so it reconciles -- but
    // it may not retire the rows of the backend it could not read. Those
    // removals reach a connected client as deltas, which carry no completeness
    // of their own and are applied the instant they arrive, so the snapshot's
    // `complete: false` cannot protect them.
    if (windowMs === undefined) {
      rosterRevision.reconcile(decorated, MACHINE, { withheldTools });
    } else {
      // Each bounded representation owns an independent journal. Absence here
      // means deletion or age-out from THIS view only; it must never remove the
      // row from the authoritative all-time journal.
      const included = filterSessionsByWindow(decorated, windowMs, attentionClock.now(), pins.includes);
      rosterRevisionForWindow(windowMs).reconcile(included, MACHINE, { withheldTools });
      const expiresAt = sessionWindowRepresentationExpiry(rosterRevisionForWindow(windowMs).snapshot(), windowMs, pins.includes);
      if (expiresAt === undefined) rosterWindowExpiresAt.delete(windowMs);
      else rosterWindowExpiresAt.set(windowMs, expiresAt);
    }
  }
  return { rows: decorated, coverage: swept.coverage };
}

async function discoverMachineRosters(
  visibility: RosterVisibility,
): Promise<AggregatedMachines> {
  const generatedAt = Date.now();
  // Filtered here rather than at the route, because the aggregate contains this
  // machine's sessions AND every peer's: a client that cannot decode an agent
  // must not receive its sessions from any of them. Peers are asked as a
  // current client (see `fetchPeerMachineRoster`), so what arrives is everything
  // this broker can decode, and this narrows it to what the CALLER can.
  // `allowSweeping: false`. The aggregate is a routing table, and it says of each
  // machine whether it can be trusted to deny a session. An early mid-sweep answer
  // would make this machine degraded on every cold call for an ordinary reason,
  // which is both noise and a lie about its health. Waiting for the sweep leaves
  // `complete: false` meaning what it should: a leg was lost, not still running.
  const localRoster = await discoverLocalRoster(false, undefined, generatedAt, false);
  const local = localMachineRoster(
    MACHINE,
    visibleSessions(localRoster.rows, visibility),
    undefined,
    generatedAt,
    localRoster.coverage.kind === 'complete',
  );
  const peers = (await Promise.all(MACHINE_PEER_CONFIG.peers.map((peer) => fetchPeerMachineRoster(peer))))
    .map((peer) => ({
      ...peer,
      sessions: visibleSessions(peer.sessions, visibility),
      sessionCount: visibleSessions(peer.sessions, visibility).length,
    }));
  const machines = [local, ...peers];
  if (MACHINE_PEER_CONFIG.error) {
    machines.push({
      machineId: 'configured-peer',
      machine: 'configured-peer',
      role: 'peer',
      status: 'degraded',
      sessions: [],
      sessionCount: 0,
      checkedAt: generatedAt,
      freshness: 'unknown',
      code: 'MACHINE_PEER_BAD_CONFIG',
      error: MACHINE_PEER_CONFIG.error,
    });
  }
  return aggregatedMachines(MACHINE, machines, generatedAt);
}

function createdSessionAttachMode(info: SessionInfo): AttachMode | undefined {
  // A live-only adapter needs an explicit #live owner: a bare connection is
  // shared with background Observe clients and therefore cannot carry socket-
  // local mutation authority. Returning the session's live instruction here
  // lets the create response bridge that intent to exactly one foreground
  // client attach. Existing live adapters are unchanged semantically; Hub
  // folds #live onto an already-established canonical live owner.
  if (info.attachMode === 'live') return 'live';
  const control = info.control;
  if (control?.terminalSync.active || control?.drive.state === 'driving') return undefined;
  if (control?.drive.supported && control.drive.state === 'observing') return 'resume';
  return info.attachMode === 'resume' ? 'resume' : undefined;
}

function parseWsClientContract(searchParams: URLSearchParams): {
  client?: ClientContractIdentity;
  clientVersion?: string;
  error?: string;
} {
  const revisionRaw = searchParams.get('contractRevision');
  const minimumRaw = searchParams.get('minimumBrokerRevision');
  const surfaceHash = searchParams.get('contractSurfaceHash')?.trim() || undefined;
  const clientVersion = searchParams.get('clientVersion')?.trim() || undefined;
  if (revisionRaw == null) {
    if (minimumRaw != null || surfaceHash) return { error: 'contractRevision is required with contract metadata' };
    if (clientVersion && (clientVersion.length > 64 || /[\0\r\n]/.test(clientVersion))) {
      return { error: 'clientVersion must be a short printable value' };
    }
    return { ...(clientVersion ? { clientVersion } : {}) };
  }
  const revision = Number(revisionRaw);
  const minimumBrokerRevision = minimumRaw == null ? 0 : Number(minimumRaw);
  if (!Number.isSafeInteger(revision) || revision < 0
      || !Number.isSafeInteger(minimumBrokerRevision) || minimumBrokerRevision < 0
      || (surfaceHash && !/^fnv1a32:[a-f0-9]{8}$/.test(surfaceHash))
      || (clientVersion && (clientVersion.length > 64 || /[\0\r\n]/.test(clientVersion)))) {
    return { error: 'client contract metadata is invalid' };
  }
  return {
    client: { revision, minimumBrokerRevision, ...(surfaceHash ? { surfaceHash } : {}) },
    ...(clientVersion ? { clientVersion } : {}),
  };
}

/**
 * The contract revision a `/api/agents` caller claims, for roster filtering.
 *
 * Deliberately NOT the strict `parseWsClientContract`. That one rejects partial
 * metadata because a socket carrying half a contract identity is a client bug
 * worth failing loudly. Here the question is only "how much can you decode",
 * and every unclear answer has the same safe reading: assume the least. A
 * missing parameter is a client built before it existed, and a malformed one
 * tells us nothing — both get the legacy-safe view, which shows FEWER agents
 * and never more.
 *
 * Refusing the request instead would be worse than useless: a roster that 400s
 * over a query parameter costs the caller every agent, which is the exact
 * failure this filtering exists to prevent.
 */
function parseAgentRosterClientRevision(searchParams: URLSearchParams): number {
  const raw = searchParams.get('contractRevision');
  // A canonical non-negative decimal integer and nothing else. `Number` alone
  // would be a far wider grammar than "malformed means oldest" implies — it
  // reads `0xF`, `1e2`, `+14`, and whitespace-padded digits as numbers — and
  // every one of those is a client whose encoding we do not recognize claiming
  // a decode ability we would then act on. The only revisions this broker
  // honors are the ones a client can state plainly.
  if (raw == null || !/^(?:0|[1-9][0-9]*)$/.test(raw)) return 0;
  const revision = Number(raw);
  return Number.isSafeInteger(revision) ? revision : 0;
}

function parseInitialHistoryLimit(searchParams: URLSearchParams): number {
  const raw = searchParams.get('initialHistory');
  if (raw == null) {
    return HISTORY_MAX_MESSAGES;
  }
  const requested = Number(raw);
  if (!Number.isFinite(requested) || !Number.isInteger(requested) || requested <= 0) {
    return HISTORY_MAX_MESSAGES;
  }
  return requested > HISTORY_MAX_MESSAGES ? HISTORY_MAX_MESSAGES : requested;
}

interface WsData {
  connectionCheck?: ReturnType<typeof connectionCheck>;
  tool: string;
  id: string;
  /** Attach mode from `?mode=` (default observe). `resume` opens a DRIVABLE connection (own Hub owner)
   *  — entered only on explicit user action ("Drive"), so opening a session never auto-drives it. */
  mode?: string;
  /** Authenticated drive-attach intent from `?reason=`. Drive modes only, and
   *  per the reason/mode matrix: every reason with `resume`, and `takeover`
   *  alone with `live` (see `DRIVE_ATTACH_REASONS`). */
  reason?: DriveAttachReason;
  /** Exact owner projection an authenticated `join-existing` request is conditional on. */
  expectedOwnerRevision?: SessionOwnerRevision;
  /** Browser cache cursor; broker returns only newer durable history when valid. */
  since?: string;
  /** Requested initial durable-history tail (defaults to broker max when omitted). */
  historyLimit?: number;
  /** New clients request artifact refs; old clients omit it and receive inline adapter artifacts. */
  artifactMode?: 'inline' | 'reference';
  /** Credential-scoped, non-secret durable journal namespace. */
  identity: string;
  /** Credential/profile/incarnation-scoped staged-upload namespace. */
  uploadIdentity: string;
  principal: AuthenticatedPrincipal;
  artifactAuthorization: ArtifactAuthorizationScope;
  canDrive: boolean;
  /** Negotiated before the Hub attach; hard incompatibility forces this socket to Observe. */
  compatibility: BrokerClientCompatibility;
  /** The client asked for a read-only socket (`?readOnly=1`) because it cannot
   *  reason about this session's attach mode. The ENFORCEMENT lives in
   *  {@link compatibility}, which this folds into during the upgrade; the flag
   *  records only WHY, so a refusal can say so accurately instead of blaming a
   *  contract mismatch that did not happen. */
  readOnlyRequested: boolean;
  /** The client asked for Observe by name (`?mode=observe`). Observe is read-only
   *  on every adapter, but the Hub keys it on the bare connection, and for some
   *  adapters (OpenCode's shared serve, the Codex daemon proxy) that bare
   *  connection is the mutable writer itself. So this socket renounces the
   *  connection's authority locally: no published authority, every mutation
   *  refused. Unlike {@link readOnlyRequested} it is not folded into
   *  {@link compatibility}: the client asked to watch, not to be denied Drive, so
   *  the hello it reads keeps offering Drive and Take over. */
  observeRequested?: boolean;
  /** An actual shared/peer credential was supplied; loopback's credential-less baseline is false. */
  credentialAuthenticated: boolean;
  clientVersion?: string;
  client?: Client;
  mc?: ManagedConn;
  /** True once attach finished (session+history sent); gates inbound prompts. */
  ready?: boolean;
  /** Client→broker messages that arrived before attach finished (replayed when ready). */
  pendingInbound?: string[];
  /** Serializes PROMPTS so they reach the agent in order (and spaced — see routeInbound). */
  sendChain?: Promise<void>;
  /** Ordinary controls stay concurrent; handoff alone is an exclusive socket boundary. */
  handoffSequencer?: ClientHandoffSequencer;
  /** Timestamp of the last prompt sent, to space rapid sends (opencode reorders <~250ms apart). */
  lastPromptAt?: number;
  /** Cancels the bounded attach-time picker refresh as soon as this socket closes. */
  sessionOptionsAbort?: AbortController;
  /** Cancels and generations the per-socket history bootstrap. Late work from
   *  a closed/replaced socket must not mutate shared history state. */
  historyBootstrapAbort?: AbortController;
  /** Stable source revision that exceeded the bounded history cache. Repeated
   * pages fail closed until that source changes instead of reparsing it. */
  historyPagingUnavailableSource?: HistorySourceIdentity;
  /** True when a truncated source has no trustworthy revision probe. */
  historyPagingUnavailableWithoutIdentity?: boolean;
}

class HistoryBootstrapCancelled extends Error {}

const activePeerSockets = new Map<string, Set<ServerWebSocket<WsData>>>();

function registerPeerSocket(ws: ServerWebSocket<WsData>): void {
  if (ws.data.principal.kind !== 'peer') return;
  const sockets = activePeerSockets.get(ws.data.principal.peerId) ?? new Set();
  sockets.add(ws);
  activePeerSockets.set(ws.data.principal.peerId, sockets);
}

function unregisterPeerSocket(ws: ServerWebSocket<WsData>): void {
  if (ws.data.principal.kind !== 'peer') return;
  const sockets = activePeerSockets.get(ws.data.principal.peerId);
  if (!sockets) return;
  sockets.delete(ws);
  if (!sockets.size) activePeerSockets.delete(ws.data.principal.peerId);
}

function closePeerSockets(peerId: string): number {
  const sockets = activePeerSockets.get(peerId);
  if (!sockets) return 0;
  activePeerSockets.delete(peerId);
  for (const socket of sockets) {
    try {
      socket.close(4401, 'peer credential revoked');
    } catch {
      /* already closed */
    }
  }
  return sockets.size;
}

function socketPrincipalActive(ws: ServerWebSocket<WsData>): boolean {
  const principal = ws.data.principal;
  return principal.kind !== 'peer'
    || transportPairings.isPeerGenerationActive(principal.peerId, principal.authGeneration);
}

const MIN_PROMPT_GAP_MS = 350;
const historyPageCaches = new HistoryPageCachePool();

/**
 * When a pooled snapshot was read: the managed connection it was read for, how many transcript rows
 * that connection had delivered live by then, and whether a turn was running while it was read.
 *
 * A source revision is not always exact. OpenCode's moves only every few writes, so a snapshot
 * pooled under the current revision can be missing rows the session has since written, and it was
 * answered from as if it were current: a refresh came back empty and a second client's newer
 * cursors were refused as gone. A live transcript row after the read proves the snapshot is
 * behind. A snapshot read while a turn ran may end on rows the turn has rewritten since, so frames
 * and pages served from it stop at the running-turn hold even once the turn is over.
 */
type PooledHistoryRead = { mc: ManagedConn; liveWrites: number; turnRunning: boolean; sequence: number };
const pooledHistoryReads = new WeakMap<HistoryPageCache, PooledHistoryRead>();
/** Counts pooled reads as they begin, so a request can tell a snapshot read for it from an older one. */
let pooledHistoryReadSequence = 0;

function beginPooledHistoryRead(mc: ManagedConn | undefined): PooledHistoryRead | undefined {
  return mc
    ? { mc, liveWrites: mc.liveHistoryWrites, turnRunning: mc.turnInFlight(), sequence: ++pooledHistoryReadSequence }
    : undefined;
}

/** A mark taken when a request arrives, for {@link pooledHistoryReadAfter}. */
function pooledHistoryReadMark(): number {
  return pooledHistoryReadSequence;
}

/**
 * Whether [cache] was read after [mark]: it then already reflects every cursor the request
 * carries, and a refusal from it is the answer, never a reason to read the source again.
 */
function pooledHistoryReadAfter(cache: HistoryPageCache, mark: number): boolean {
  return (pooledHistoryReads.get(cache)?.sequence ?? 0) > mark;
}

function notePooledHistoryRead(cache: HistoryPageCache, read: PooledHistoryRead | undefined): void {
  if (!read) return;
  pooledHistoryReads.set(cache, { ...read, turnRunning: read.turnRunning || read.mc.turnInFlight() });
}

/**
 * Whether a pooled generic snapshot is behind its session (see {@link PooledHistoryRead}). A native
 * capture is one observation of an immutable prefix, identified exactly, so it is never judged
 * stale this way.
 */
function pooledHistoryCacheBehind(cache: HistoryPageCache, mc: ManagedConn): boolean {
  if (cache.kind !== 'encoded') return false;
  const read = pooledHistoryReads.get(cache);
  if (!read) return false;
  return read.mc !== mc || mc.liveHistoryWrites > read.liveWrites;
}

/**
 * Whether [code], refused from pooled [cache], may only mean the snapshot is behind the session, so
 * that one fresh read must decide it. A cursor beyond the snapshot is gone from it. A generic
 * snapshot read while a turn ran can also hold a row the turn has rewritten since (text that was
 * still streaming), which a cursor from a later read of the same coarse revision covers as it now
 * is. A snapshot read while the session was idle holds no such row, so a cursor that diverges from
 * it has diverged from the session, and is refused without another read.
 */
function pooledSnapshotRefusal(cache: HistoryPageCache, code: string | undefined): boolean {
  if (code === 'HISTORY_CURSOR_GONE') return true;
  return code === 'HISTORY_CURSOR_DIVERGED'
    && cache.kind === 'encoded'
    && pooledHistoryReads.get(cache)?.turnRunning === true;
}

/** Whether frames and pages served from [cache] stop at the running-turn hold. */
function pooledHistoryCacheHolds(cache: HistoryPageCache, mc: ManagedConn): boolean {
  return mc.turnInFlight() || pooledHistoryReads.get(cache)?.turnRunning === true;
}

function historyPageCacheScope(
  tool: string,
  id: string,
  artifactMode: 'inline' | 'reference' | undefined,
): string {
  return createHash('sha256')
    .update(tool)
    .update('\0')
    .update(id)
    .update('\0')
    .update(artifactMode ?? 'inline')
    .digest('base64url');
}

async function readHistorySourceIdentity(
  connection: SessionConnection,
): Promise<HistorySourceIdentity | undefined> {
  try {
    return validHistorySourceIdentity(
      await connection.getHistorySourceIdentity?.(),
    );
  } catch {
    return undefined;
  }
}

function sameHistorySourceRevision(
  left: HistorySourceIdentity | undefined,
  right: HistorySourceIdentity | undefined,
): left is HistorySourceIdentity {
  return Boolean(
    left
    && right
    && left.revision === right.revision
    && historySourceStillContainsSnapshot(left, right),
  );
}

/**
 * Test observability for native history reads: `COSYNCING_TEST_HISTORY_READ_METRICS=1` logs each read
 * to stderr, and (source runs only) `COSYNCING_TEST_HISTORY_READ_LOG` appends it to that file before
 * the read starts, so a test that has received the frame the read produced can count reads exactly.
 */
const HISTORY_READ_LOG = BUILD_INFO.packaged ? '' : process.env.COSYNCING_TEST_HISTORY_READ_LOG?.trim() ?? '';
function noteHistoryRead(kind: string, connection: SessionConnection): void {
  const line = `${kind} ${connection.info.tool}:${connection.info.id}`;
  if (process.env.COSYNCING_TEST_HISTORY_READ_METRICS === '1') console.error(`[h1-history-read] ${line}`);
  if (HISTORY_READ_LOG) {
    try {
      appendFileSync(HISTORY_READ_LOG, `${line}\n`);
    } catch {
      // A test ledger never fails a read.
    }
  }
}

async function readNativeHistory(
  connection: SessionConnection,
  artifactMode: 'inline' | 'reference' | undefined,
  reason: 'attach' | 'page-cache-miss' | 'refresh',
  signal?: AbortSignal,
): Promise<
  | { kind: 'history'; messages: AgentMessage[] }
  | { kind: 'unavailable' }
> {
  noteHistoryRead(reason, connection);
  try {
    return {
      kind: 'history',
      messages: await connection.getHistory({ artifactMode, signal }),
    };
  } catch {
    return { kind: 'unavailable' };
  }
}

/**
 * Whether the paging route will be able to serve pages over one generic history
 * read, and the page cache for it when the read is an exact snapshot.
 *
 * - `seeded`: the read matched one source revision and its cache is pooled.
 * - `fits`: the rows fit the paging cache and a page request (which reads the
 *   current source) resolves them, but no cache was pooled: the source only
 *   appended while it was read, or the caller asked for no seeding.
 * - `resource-limit`: the history does not fit the paging cache.
 * - `unversioned`: the source has no identity; every page is refused.
 * - `moved`: the source was rewritten while it was read.
 *
 * Only the first two may name a page boundary (`endCursor`); the rest withhold
 * it, because a client treats that boundary as permission to release rows.
 */
type HistoryPagingReadiness = 'seeded' | 'fits' | 'resource-limit' | 'unversioned' | 'moved';

/**
 * [seed] pools the page cache for an exact snapshot. A truncated frame seeds, so
 * its older boundary pages the snapshot it was cut from. An untruncated frame
 * only needs the verdict, and a page request builds its cache lazily as before,
 * so it asks for none: the verdict is then [fingerprint]-memoised and usually
 * settled without encoding (see {@link historyFitsEncodedPageCache}).
 */
function seedHistoryPageCache(options: {
  scope: string;
  sourceBefore?: HistorySourceIdentity;
  sourceAfter?: HistorySourceIdentity;
  history: AgentMessage[];
  seed: boolean;
  fingerprint?: string;
  /** When [history] was read (see PooledHistoryRead). */
  read?: PooledHistoryRead;
}): HistoryPagingReadiness {
  const { scope, sourceBefore, sourceAfter, history, seed, fingerprint, read } = options;
  if (!sourceBefore || !sourceAfter) return 'unversioned';
  if (!sameHistorySourceRevision(sourceBefore, sourceAfter)) {
    if (!historySourceStillContainsSnapshot(sourceBefore, sourceAfter)) {
      return 'moved';
    }
    return historyFitsEncodedPageCache(sourceBefore, history, fingerprint)
      ? 'fits'
      : 'resource-limit';
  }
  const cached = historyPageCaches.get(scope, sourceAfter);
  if (cached && read && pooledHistoryCacheBehind(cached, read.mc)) {
    // This attach read the session itself, so a pooled snapshot of the same revision that has
    // fallen behind it is replaced, never trusted.
    historyPageCaches.delete(scope);
  } else if (
    cached
    && sameHistorySourceIdentity(cached.sourceIdentity, sourceAfter)
  ) {
    return 'seeded';
  }
  if (!seed) {
    return historyFitsEncodedPageCache(sourceBefore, history, fingerprint)
      ? 'fits'
      : 'resource-limit';
  }
  const cache = EncodedHistoryPageCache.create(sourceBefore, history);
  if (!cache || !historyPageCaches.put(scope, cache)) {
    return 'resource-limit';
  }
  notePooledHistoryRead(cache, read);
  return 'seeded';
}

/**
 * Why one page-cache build did not produce a cache (H1b).
 *
 * These used to be one `undefined`, which the socket then reported as
 * `HISTORY_PAGE_RESOURCE_LIMIT` and remembered as permanently unavailable. An
 * active Codex rollout appends while it is being indexed, so an ordinary append
 * read as "this history is too large" and poisoned paging for the connection.
 */
type HistoryPageCacheOutcome =
  /** A usable index for the requested source. */
  | { kind: 'cache'; cache: HistoryPageCache }
  /** The source moved while it was being read. Transient: retry is meaningful. */
  | { kind: 'source-changed' }
  /** Measured entry/count/byte overflow. Terminal for this source revision. */
  | { kind: 'resource-limit' };

/**
 * Read one immutable native prefix and index it, or say precisely why not.
 *
 * When the adapter can capture a prefix ({@link SessionConnection.captureHistorySnapshot}) the
 * identity and the messages come from the same observation by construction, so an append during the
 * read is not even visible here. The messages are encoded into the paging budget as they arrive, so
 * that budget is what stops an oversized source — during the read, not after it. Otherwise the
 * two-probe fallback still detects a moving source, and now reports it as transient rather than as
 * a resource limit.
 */
async function readHistoryPagePrefix(options: {
  source: HistorySourceIdentity;
  connection: SessionConnection;
  artifactMode: 'inline' | 'reference' | undefined;
  mc?: ManagedConn;
}): Promise<HistoryPageCacheOutcome> {
  const { source, connection, artifactMode } = options;
  const read = beginPooledHistoryRead(options.mc);
  const outcome = await readHistoryPagePrefixUnrecorded(source, connection, artifactMode);
  if (outcome.kind === 'cache') notePooledHistoryRead(outcome.cache, read);
  return outcome;
}

async function readHistoryPagePrefixUnrecorded(
  source: HistorySourceIdentity,
  connection: SessionConnection,
  artifactMode: 'inline' | 'reference' | undefined,
): Promise<HistoryPageCacheOutcome> {
  if (connection.openHistorySnapshot) {
    try {
      const snapshot = await connection.openHistorySnapshot();
      if (!snapshot) return { kind: 'source-changed' };
      if (!historySourceStillContainsSnapshot(snapshot.identity, source)
        && !historySourceStillContainsSnapshot(source, snapshot.identity)) return { kind: 'source-changed' };
      return { kind: 'cache', cache: await storedHistoryIndex(snapshot) };
    } catch (error) {
      return { kind: ['HISTORY_RECORD_RESOURCE_LIMIT', 'SQLITE_FULL', 'SQLITE_NOMEM', 'ENOSPC', 'ENOMEM'].includes((error as { code?: string })?.code ?? '') ? 'resource-limit' : 'source-changed' };
    }
  }
  if (typeof connection.captureHistorySnapshot === 'function') {
    noteHistoryRead('page-cache-miss', connection);
    // Offset-backed readers can resolve rows directly from the native file.
    // The 32 MiB cap still includes the reader plus every cursor and offset.
    const indexedBuilder = new IndexedHistoryPageCacheBuilder(
      undefined, connection.historyUsesNativeOffsets ? 200_000 : undefined,
    );
    const captured = await Promise.resolve(connection.captureHistorySnapshot(indexedBuilder, { artifactMode }))
      .catch(() => undefined);
    if (!captured) return { kind: 'source-changed' };
    // Either side may have measured the overflow: the adapter's own source bound, or this builder
    // refusing further messages. Both are terminal for this source — the next request reads the
    // same bytes, so reporting it as transient is an infinite retry.
    if (isHistorySnapshotRefusal(captured) || indexedBuilder.exceededBudget) {
      return { kind: 'resource-limit' };
    }
    // The captured prefix must still be one the requested cursor space belongs to. An append beyond
    // it is fine; a rewrite or shrink is not.
    if (
      !historySourceStillContainsSnapshot(captured.identity, source)
      && !historySourceStillContainsSnapshot(source, captured.identity)
    ) {
      return { kind: 'source-changed' };
    }
    const cache = indexedBuilder.finish(captured.identity, captured.reader);
    return cache ? { kind: 'cache', cache } : { kind: 'resource-limit' };
  }
  const history = await readNativeHistory(connection, artifactMode, 'page-cache-miss');
  if (history.kind === 'unavailable') return { kind: 'source-changed' };
  const sourceAfter = await readHistorySourceIdentity(connection);
  if (!sameHistorySourceRevision(source, sourceAfter)) return { kind: 'source-changed' };
  const cache = EncodedHistoryPageCache.create(source, cursorDurableHistory(history.messages).durable);
  return cache ? { kind: 'cache', cache } : { kind: 'resource-limit' };
}

/**
 * Completed bounded-tail fallbacks, pooled per attach scope (H1d).
 *
 * Before this pool every attach of an over-index source re-streamed the WHOLE
 * source through the bounded sink — O(source) work per attach, serialized in
 * front of the history frame. An active large session's clients reattach
 * often, and when the scan outlasts a client's own attach deadline the client
 * abandons the socket and retries, which re-runs the scan — the loop that
 * starved live delivery for exactly the largest, busiest rollouts. The pool
 * keeps the last finished sink and replay per scope: an unchanged source is
 * answered from memory, an append-grown one pays only the delta through the
 * adapter's capture resume, and anything else pays the full scan it always
 * paid. Entries are few, small (one client window plus bounded enrichment),
 * and idle-expired on the same TTL as the page-cache pool.
 */
const BOUNDED_TAIL_FALLBACK_MAX_ENTRIES = 4;
type BoundedTailFallbackEntry = {
  identity: HistorySourceIdentity;
  sink: BoundedTailHistorySnapshotSink;
  fallback: BoundedTailHistoryFallback;
  lastUsedMs: number;
};
const boundedTailFallbacks = new Map<string, BoundedTailFallbackEntry>();
const boundedTailFallbackFlights = new Map<
  string,
  Promise<BoundedTailHistoryFallback | undefined>
>();

function pruneBoundedTailFallbacks(now: number): void {
  for (const [key, entry] of boundedTailFallbacks) {
    if (now - entry.lastUsedMs > HISTORY_PAGE_CACHE_IDLE_TTL_MS) {
      boundedTailFallbacks.delete(key);
    }
  }
  while (boundedTailFallbacks.size > BOUNDED_TAIL_FALLBACK_MAX_ENTRIES) {
    let oldestKey: string | undefined;
    let oldestMs = Number.POSITIVE_INFINITY;
    for (const [key, entry] of boundedTailFallbacks) {
      if (entry.lastUsedMs < oldestMs) {
        oldestMs = entry.lastUsedMs;
        oldestKey = key;
      }
    }
    if (oldestKey === undefined) break;
    boundedTailFallbacks.delete(oldestKey);
  }
}

function boundedTailReadMetric(kind: string, connection: SessionConnection): void {
  noteHistoryRead(kind, connection);
}

/** Whether a pooled capture may be extended by appended bytes instead of rebuilt. */
function boundedTailAppendLineage(
  pooled: HistorySourceIdentity,
  source: HistorySourceIdentity,
): boolean {
  return pooled.sourceId === source.sourceId
    && pooled.rewriteToken !== undefined
    && pooled.rewriteToken === source.rewriteToken
    && (source.appendPosition ?? 0) >= (pooled.appendPosition ?? 0);
}

/**
 * Read the newest bounded window of a history whose INDEX does not fit (H1c).
 *
 * This is the only thing standing between a genuine resource refusal and an
 * empty session. The sink evicts instead of refusing, so peak retention is one
 * client-sized window regardless of source size, and nothing about the whole
 * native history is materialized. It exists exactly for sources beyond the
 * public paging contract; inside that contract the index build succeeds and
 * this is never reached.
 *
 * `undefined` means even this could not run — an over-contract native source,
 * an oversized record, or a source that moved mid-read. The caller must then
 * keep whatever the client already holds rather than replace it.
 */
async function readBoundedTailHistoryReplay(options: {
  scope: string;
  source: HistorySourceIdentity;
  connection: SessionConnection;
  artifactMode: 'inline' | 'reference' | undefined;
}): Promise<BoundedTailHistoryFallback | undefined> {
  const { scope, source, connection, artifactMode } = options;
  if (typeof connection.captureHistorySnapshot !== 'function') return undefined;
  // Serialize per scope, so concurrent attaches of one session collapse into a
  // single scan plus cheap continuations instead of N interleaved whole-source
  // scans stretching each other's wall clock. Bounded: each awaited flight
  // resolves, and a fresh flight behind it is this caller's own work.
  for (let round = 0; round < 8; round += 1) {
    const flight = boundedTailFallbackFlights.get(scope);
    if (!flight) break;
    await flight.catch(() => undefined);
  }
  const now = Date.now();
  pruneBoundedTailFallbacks(now);
  const pooled = boundedTailFallbacks.get(scope);
  if (pooled && sameHistorySourceIdentity(pooled.identity, source)) {
    pooled.lastUsedMs = now;
    boundedTailReadMetric('bounded-tail-cached', connection);
    return pooled.fallback;
  }
  const resumable = pooled !== undefined
    && boundedTailAppendLineage(pooled.identity, source);
  const flight = (async (): Promise<BoundedTailHistoryFallback | undefined> => {
    const captureInto = async (
      sink: BoundedTailHistorySnapshotSink,
      resumedSink: boolean,
    ): Promise<BoundedTailHistoryFallback | undefined | 'retry-fresh'> => {
      const captured = await Promise.resolve(
        connection.captureHistorySnapshot!(sink, { artifactMode }),
      ).catch(() => undefined);
      if (!captured || isHistorySnapshotRefusal(captured)) {
        // A failed or refused pass may have partially fed this sink; nothing
        // pooled from it can be trusted again.
        boundedTailFallbacks.delete(scope);
        // A pooled sink whose resume the adapter rejected (the source moved out
        // from under the lineage check) still deserves the full read a
        // first-time attach would get; a refusal is terminal either way.
        return !captured && resumedSink ? 'retry-fresh' : undefined;
      }
      if (
        !historySourceStillContainsSnapshot(captured.identity, source)
        && !historySourceStillContainsSnapshot(source, captured.identity)
      ) {
        boundedTailFallbacks.delete(scope);
        return undefined;
      }
      const skippedRecords = Math.max(0, Math.trunc(captured.skippedRecords ?? 0));
      // A skipped record never reached the sink, so a newer `update_plan` inside it
      // could not supersede anything and the older projection would replay as
      // CURRENT (round 6, P1-2). This is the one place that knows both facts — the
      // adapter's skip count and the sink still holding its state — so the capture
      // gives up its latest-wins state claims here, before the replay is frozen.
      if (skippedRecords > 0) sink.suppressStateAuthority();
      const replay = sink.finish(captured.identity);
      const fallback: BoundedTailHistoryFallback = {
        replay,
        skippedRecords,
        clippedMessages: replay.clippedMessages,
        omittedMessages: replay.omittedMessages,
        supersededMessages: replay.supersededMessages,
        unverifiedStateMessages: replay.unverifiedStateMessages,
      };
      boundedTailFallbacks.set(scope, {
        identity: captured.identity,
        sink,
        fallback,
        lastUsedMs: Date.now(),
      });
      pruneBoundedTailFallbacks(Date.now());
      return fallback;
    };
    if (resumable) {
      boundedTailReadMetric('bounded-tail-resume', connection);
      const resumed = await captureInto(pooled!.sink, true);
      if (resumed !== 'retry-fresh') return resumed;
    }
    boundedTailReadMetric('bounded-tail-fallback', connection);
    // No `acceptsLocations`: this deliberately takes the adapter's plain
    // streaming path, so none of the random-access index budgets apply.
    const fresh = await captureInto(new BoundedTailHistorySnapshotSink(), false);
    return fresh === 'retry-fresh' ? undefined : fresh;
  })();
  boundedTailFallbackFlights.set(scope, flight);
  try {
    return await flight;
  } finally {
    boundedTailFallbackFlights.delete(scope);
  }
}

/**
 * What the bounded-tail fallback produced, and what it had to give up doing so.
 *
 * The losses travel with the replay because the FRAME is where they have to be
 * admitted. "The newest messages are shown" is false when a record was skipped
 * for being unreadably large, false again when a message was shortened to fit,
 * and false again when one was left out entirely — and a client cannot tell any
 * of the three from the messages it receives (H1c rounds 3-4, finding 5).
 */
type BoundedTailHistoryFallback = {
  replay: BoundedTailHistoryReplay;
  /** Records the adapter passed over because no bounded window could hold them. */
  skippedRecords: number;
  /** Retained rows carrying a bounded, shortened stand-in instead of their real body. */
  clippedMessages: number;
  /** Rows left out entirely because no stand-in could be built for their variant. */
  omittedMessages: number;
  /** Rows withheld because a newer same-key state update could not be sent. */
  supersededMessages: number;
  /** State rows withheld because a skipped record left them unverifiable. */
  unverifiedStateMessages: number;
};

/**
 * The gap prose for a bounded-tail replacement window.
 *
 * Deliberately built from the existing {@link HISTORY_PAGE_RESOURCE_LIMIT} /
 * `HISTORY_PAGE_SOURCE_CHANGED` codes and nothing else: the client keys its
 * localized copy off the CODE and shows this text only behind the technical
 * details expander, so a new code would mean new ARB strings, a new client
 * release, and an older client rendering an unrecognized gap. The facts belong
 * in the sentence instead, where every broker revision can carry them.
 */
function boundedTailGapMessage(
  kind: 'resource-limit' | 'source-changed',
  losses: {
    skippedRecords: number;
    clippedMessages: number;
    omittedMessages: number;
    supersededMessages: number;
    unverifiedStateMessages: number;
  },
): string {
  const incomplete = losses.skippedRecords > 0
    || losses.omittedMessages > 0
    || losses.supersededMessages > 0
    || losses.unverifiedStateMessages > 0;
  const shown = incomplete
    ? 'the newest readable messages are shown'
    : 'the newest messages are shown';
  const notes: string[] = [];
  if (losses.skippedRecords > 0) {
    // "in this history", not "in this window": `skippedRecords` counts the
    // whole captured source and the skip positions are not tracked, so any
    // claim about WHERE they were would be invented (round 4).
    notes.push(
      `${losses.skippedRecords} oversized record${losses.skippedRecords === 1 ? '' : 's'} in this history could not be read`,
    );
  }
  if (losses.omittedMessages > 0) {
    notes.push(
      `${losses.omittedMessages} message${losses.omittedMessages === 1 ? ' was' : 's were'} too large to include`,
    );
  }
  if (losses.clippedMessages > 0) {
    notes.push(
      `${losses.clippedMessages} message${losses.clippedMessages === 1 ? ' was' : 's were'} too large to send in full and only the beginning is shown`,
    );
  }
  if (losses.supersededMessages > 0) {
    // Deliberately a DIFFERENT reason from the oversized cases above: these
    // rows fit, and are missing because a newer update to the same state could
    // not be sent, so replaying them would present superseded state as current.
    notes.push(
      `${losses.supersededMessages} earlier state update${losses.supersededMessages === 1 ? ' was' : 's were'} withheld because a newer version of that state could not be sent`,
    );
  }
  if (losses.unverifiedStateMessages > 0) {
    // A third, distinct reason: nothing newer was SEEN for these keys. Part of
    // the source could not be read at all, so the capture cannot prove they are
    // still current, and asserting them would be a guess.
    notes.push(
      `${losses.unverifiedStateMessages} state update${losses.unverifiedStateMessages === 1 ? ' was' : 's were'} withheld because unreadable records mean current state could not be verified`,
    );
  }
  const detail = notes.length > 0 ? ` ${notes.join('; ')}.` : '';
  return kind === 'resource-limit'
    ? `This native history exceeds the bounded paging index; ${shown} and earlier ones cannot be loaded.${detail}`
    : `This session changed while its history was being read; ${shown}. Reconnect to retry.${detail}`;
}

async function buildCurrentHistoryPageCache(options: {
  scope: string;
  source: HistorySourceIdentity;
  connection: SessionConnection;
  artifactMode: 'inline' | 'reference' | undefined;
  mc?: ManagedConn;
}): Promise<HistoryPageCacheOutcome> {
  const { scope, source, connection, artifactMode, mc } = options;
  const pooled = mc ? historyPageCaches.getExact(scope, source) : undefined;
  if (pooled && mc && pooledHistoryCacheBehind(pooled, mc)) historyPageCaches.delete(scope);
  // The pool stores only successful builds, so the typed failure is carried
  // beside the single-flight promise rather than inside it. It starts as the
  // transient outcome so a build this caller coalesced onto — or one another
  // caller superseded — reports "retry", never "too large".
  let failure: Exclude<HistoryPageCacheOutcome, { kind: 'cache' }> = { kind: 'source-changed' };
  const cache = await historyPageCaches.getOrCreate(
    scope,
    source,
    async () => {
      const outcome = await readHistoryPagePrefix({ source, connection, artifactMode, mc });
      if (outcome.kind === 'cache') return outcome.cache;
      failure = outcome;
      return undefined;
    },
    { exact: true },
  );
  return cache ? { kind: 'cache', cache } : failure;
}

/**
 * What a `history-refresh` of a session without snapshot capture is answered from.
 *
 * Such an adapter can only be read whole, so a refresh used to read and rehash its entire history
 * per request and per client. An exact read is now pooled as the scope's page cache: every later
 * refresh, page and client of the same source revision is answered from it without another read,
 * and concurrent requests for one revision share a single read. A source that only appended while
 * it was read is still answered from that read, but not pooled, because no revision describes it.
 */
type GenericRefreshSource =
  | { kind: 'cache'; cache: EncodedHistoryPageCache }
  | { kind: 'appended'; durable: AgentMessage[] }
  | { kind: 'resource-limit'; exact: boolean }
  | { kind: 'unavailable' | 'unversioned' | 'moved' };

const genericRefreshReads = new Map<string, Promise<GenericRefreshSource>>();

function currentGenericRefreshSource(options: {
  scope: string;
  source: HistorySourceIdentity;
  connection: SessionConnection;
  artifactMode: 'inline' | 'reference' | undefined;
  mc: ManagedConn;
  /** Read the source even when a current-looking snapshot is pooled. */
  bypassPool?: boolean;
}): Promise<GenericRefreshSource> {
  const pooled = historyPageCaches.getExact(options.scope, options.source);
  if (pooled && (options.bypassPool || pooledHistoryCacheBehind(pooled, options.mc))) {
    historyPageCaches.delete(options.scope);
  } else if (pooled?.kind === 'encoded') {
    return Promise.resolve({ kind: 'cache', cache: pooled });
  }
  const key = `${options.scope}\0${JSON.stringify(options.source)}`;
  const inFlight = genericRefreshReads.get(key);
  if (inFlight) return inFlight;
  const read = readGenericRefreshSource(options);
  genericRefreshReads.set(key, read);
  const settle = () => {
    if (genericRefreshReads.get(key) === read) genericRefreshReads.delete(key);
  };
  read.then(settle, settle);
  return read;
}

async function readGenericRefreshSource(options: {
  scope: string;
  source: HistorySourceIdentity;
  connection: SessionConnection;
  artifactMode: 'inline' | 'reference' | undefined;
  mc: ManagedConn;
}): Promise<GenericRefreshSource> {
  const { scope, source, connection, artifactMode } = options;
  const read = beginPooledHistoryRead(options.mc);
  const history = await readNativeHistory(connection, artifactMode, 'refresh');
  if (history.kind === 'unavailable') return { kind: 'unavailable' };
  const sourceAfter = await readHistorySourceIdentity(connection);
  if (!sourceAfter) return { kind: 'unversioned' };
  const durable = cursorDurableHistory(history.messages).durable;
  if (sameHistorySourceRevision(source, sourceAfter)) {
    // The same readiness the attach decides before it names an end boundary.
    const cache = EncodedHistoryPageCache.create(source, durable);
    if (!cache || !historyPageCaches.put(scope, cache)) return { kind: 'resource-limit', exact: true };
    notePooledHistoryRead(cache, read);
    return { kind: 'cache', cache };
  }
  if (!historySourceStillContainsSnapshot(source, sourceAfter)) return { kind: 'moved' };
  return historyFitsEncodedPageCache(source, durable, historyDelta(durable).cursor)
    ? { kind: 'appended', durable }
    : { kind: 'resource-limit', exact: false };
}

function isPromptClientMessage(kind: unknown): boolean {
  return kind === 'prompt' || kind === 'file' || kind === 'command' || kind === 'plan-action' || kind === 'artifact-interaction';
}

function isMutatingClientMessage(kind: unknown): boolean {
  return kind === 'prompt' || kind === 'file' || kind === 'approve' || kind === 'answer' || kind === 'reject-question' || kind === 'command' || kind === 'plan-action' || kind === 'artifact-interaction' || kind === 'set-agent' || kind === 'handoff';
}

function pendingReplayKey(message: AgentMessage): string | undefined {
  if (message.type === 'permission-request' || message.type === 'question-request') return `${message.type}:${message.requestId}`;
  return undefined;
}

function pendingReplayEventKey(event: WireEvent): string | undefined {
  return event.kind === 'message' ? pendingReplayKey(event.message) : undefined;
}

function parseClientMessageId(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw !== 'string') return '';
  const id = raw.trim();
  if (!id || id.length > 160 || !/^[A-Za-z0-9._:-]+$/.test(id)) return '';
  return id;
}

/** Contract revision that introduced durable, versioned shared composer drafts. Clients at or above
 *  it understand draft revisions, so they can be sent clear tombstones; older ones cannot. */
const DURABLE_DRAFT_CONTRACT_REVISION = 3;

/** Draft writes base their optimistic-concurrency check on the last broker revision the writer
 *  observed. Absent/malformed values degrade to a legacy last-writer-wins write. */
function parseDraftBaseRevision(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
}

function ticketFromClientMessage(msg: any): string {
  return typeof msg?.attachTicket === 'string'
    ? msg.attachTicket.trim()
    : typeof msg?.cursor === 'string'
      ? msg.cursor.trim()
      : '';
}

function handleProtocolReceipt(ws: ServerWebSocket<WsData>, msg: any): void {
  const receipt = msg?.kind === 'nack' ? 'nack' : 'ack';
  const attachTicket = ticketFromClientMessage(msg);
  const parsedClientMessageId = parseClientMessageId(msg?.clientMessageId);
  const clientMessageId = parsedClientMessageId || undefined;
  const send = (event: WireEvent) => sendJson(ws, event);
  if (!attachTicket || parsedClientMessageId === '') {
    send({
      kind: 'nack',
      code: 'ACK_INVALID',
      message: !attachTicket ? 'ack/nack requires an attach ticket' : 'clientMessageId must be a short ASCII token',
      ...(attachTicket ? { attachTicket } : {}),
      ...(clientMessageId ? { clientMessageId } : {}),
    });
    return;
  }
  const outcome = protocolJournal.receiveTicket({
    identity: ws.data.identity,
    tool: ws.data.tool,
    sessionId: ws.data.id,
  }, attachTicket, receipt);
  if (outcome.status === 'unknown') {
    send({
      kind: 'nack',
      code: 'ACK_UNKNOWN_TARGET',
      message: 'ack/nack references an unknown or expired attach ticket',
      attachTicket,
      ...(clientMessageId ? { clientMessageId } : {}),
    });
    return;
  }
  if (outcome.status === 'conflict') {
    send({
      kind: 'nack',
      code: 'ACK_CONFLICT',
      message: `attach ticket was already ${outcome.prior === 'ack' ? 'committed' : 'nacked'}`,
      attachTicket,
      ...(clientMessageId ? { clientMessageId } : {}),
    });
    return;
  }
  send({
    kind: 'ack',
    ack: receipt,
    attachTicket,
    ...(clientMessageId ? { clientMessageId } : {}),
    ...(outcome.duplicate ? { duplicate: true } : {}),
  });
}

function healthWithSecurityState(): Record<string, unknown> {
  const inspections = inspectDurableSchemas();
  const recoveredCorruption = inspectDurableCorruptionEvidence();
  // What the paired-device registry could not use from its store, beyond what the file inspection sees
  // (a store it cannot read, a record it refuses). Its codes may repeat the inspection's; they are merged.
  const peerStore = transportPairings.storeEvidence();
  const critical = [
    ...inspections.filter((item) =>
      item.status === 'unsafe' || item.status === 'malformed' || item.status === 'unsupported-version'),
    ...peerStore.filter((item) => item.severity === 'critical'),
  ];
  const migrations = inspections.filter((item) => item.status === 'migration-required');
  const refusedPeerRecords = peerStore.filter((item) => item.severity === 'degraded');
  const securityStatus = critical.length > 0
    ? 'critical'
    : migrations.length > 0 || recoveredCorruption.length > 0 || refusedPeerRecords.length > 0 ? 'degraded' : 'healthy';
  const status = latestBrokerHealth.status === 'critical' || securityStatus === 'critical'
    ? 'critical'
    : latestBrokerHealth.status === 'degraded' || securityStatus === 'degraded' ? 'degraded' : 'healthy';
  const checkedAt = Date.now();
  return {
    ...latestBrokerHealth,
    status,
    checkedAt: Math.max(latestBrokerHealth.checkedAt, checkedAt),
    components: {
      ...latestBrokerHealth.components,
      'security-state': {
        status: securityStatus,
        detailCodes: [...new Set([...critical, ...migrations, ...recoveredCorruption, ...refusedPeerRecords]
          .map((item) => item.detailCode))],
        checkedAt,
      },
    },
  };
}

/**
 * [effect] `'deliver'` stores what a reference points at (the diff blob, a
 * `data:` artifact's bytes); `'measure'` builds the identical shape with no
 * storage at all, for a caller that only needs the row's delivered size.
 */
function refMessage(
  tool: string,
  id: string,
  mode: 'inline' | 'reference' | undefined,
  message: AgentMessage,
  brokerUrl?: string,
  authorization?: ArtifactAuthorizationScope,
  effect: 'deliver' | 'measure' = 'deliver',
): AgentMessage {
  if (mode === 'reference' && message.type === 'tool-result') {
    const callId = message.callId || 'diff';
    return buildDiffRefMessage(message, INLINE_DIFF_CAP, (body) =>
      effect === 'measure'
        ? artifactStore.previewDiff(tool, id, `${id}:${callId}`, body, brokerUrl, authorization)
        : artifactStore.stashDiff(tool, id, `${id}:${callId}`, body, brokerUrl, authorization),
    );
  }
  if (message.type !== 'file-artifact') return message;
  if (mode !== 'reference') return artifactStore.displayOnly(message);
  return effect === 'measure'
    ? artifactStore.previewReference({ tool, id }, message, brokerUrl, authorization)
    : artifactStore.toReference({ tool, id }, message, brokerUrl, authorization);
}

/**
 * The shape one history row takes on egress to a connection in [mode] — the
 * ONE transform history frames and pages apply ({@link refMessages}), and so
 * the one their decoded-size bound measures. A reference-mode connection
 * receives an oversized diff as a small `diffRef`; an inline one receives the
 * row unchanged. The bound measures with `effect: 'measure'`: it sizes rows it
 * may then trim away, so it must neither store a blob nor fail on storage.
 */
function historyEgressMessage(
  tool: string,
  id: string,
  mode: 'inline' | 'reference' | undefined,
  message: AgentMessage,
  brokerUrl?: string,
  authorization?: ArtifactAuthorizationScope,
  effect: 'deliver' | 'measure' = 'deliver',
): AgentMessage {
  return mode === 'reference'
    ? refMessage(tool, id, mode, message, brokerUrl, authorization, effect)
    : message;
}

function refMessages(
  tool: string,
  id: string,
  mode: 'inline' | 'reference' | undefined,
  messages: AgentMessage[],
  brokerUrl?: string,
  authorization?: ArtifactAuthorizationScope,
): AgentMessage[] {
  return mode === 'reference'
    ? messages.map((m) => historyEgressMessage(tool, id, mode, m, brokerUrl, authorization))
    : messages;
}

/**
 * Route a client→broker message. PROMPTS go on a per-socket chain AND are spaced ≥350ms apart,
 * because opencode reorders prompts that arrive back-to-back (a rapid-fire queue would render out
 * of order). Everything else (commands, approvals, answers, files) runs IMMEDIATELY and
 * concurrently — so a slow command (e.g. a ~47s /compact) can never head-of-line-block the socket.
 */
function routeInbound(ws: ServerWebSocket<WsData>, raw: string): void {
  let msg: any;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  if (msg?.kind === 'ack' || msg?.kind === 'nack') {
    handleProtocolReceipt(ws, msg);
    return;
  }
  if (msg?.kind === 'history-page') {
    void handleHistoryPage(ws, msg);
    return;
  }
  if (msg?.kind === 'history-refresh') {
    void handleHistoryRefresh(ws, msg);
    return;
  }
  if (peerLacksRole(ws.data.principal, 'files')
    && (msg?.kind === 'file' || msg?.kind === 'artifact-interaction')) {
    const clientMessageId = parseClientMessageId(msg?.clientMessageId) || undefined;
    sendJson(ws, {
      kind: 'nack',
      code: 'CLIENT_MESSAGE_FAILED',
      message: 'files role required',
      ...(clientMessageId ? { clientMessageId } : {}),
    } satisfies WireEvent);
    return;
  }
  if (ws.data.compatibility.readOnly && isMutatingClientMessage(msg?.kind)) {
    const clientMessageId = parseClientMessageId(msg?.clientMessageId) || undefined;
    sendJson(ws, {
      kind: 'nack',
      code: 'CLIENT_MESSAGE_FAILED',
      // A genuine incompatibility OUTRANKS the declaration. Both can be true at
      // once — an old client can also meet a mode it cannot read — and the
      // incompatibility is the fact worth telling, since it is the one the user
      // can act on by updating.
      message: ws.data.readOnlyRequested
        && ws.data.compatibility.status !== 'hard-incompatible'
        ? `read-only session: ${ws.data.compatibility.reason}`
        : `read-only compatibility mode: ${ws.data.compatibility.reason}`,
      ...(clientMessageId ? { clientMessageId } : {}),
    } satisfies WireEvent);
    return;
  }
  if (ws.data.observeRequested && isMutatingClientMessage(msg?.kind)) {
    const clientMessageId = parseClientMessageId(msg?.clientMessageId) || undefined;
    sendJson(ws, {
      kind: 'nack',
      code: 'CLIENT_MESSAGE_FAILED',
      message: 'read-only observe session: this client attached for Observe; attach to Drive before sending input',
      ...(clientMessageId ? { clientMessageId } : {}),
    } satisfies WireEvent);
    return;
  }
  const sequencer = ws.data.handoffSequencer ??= new ClientHandoffSequencer();
  if (msg?.kind === 'handoff') {
    if (sequencer.hasActiveWork) {
      // A slow command can legitimately run longer than the client's handoff
      // confirmation timeout. Refuse now instead of queuing a transfer that
      // would execute after the UI already reported failure.
      void handleClientMessage(
        ws,
        msg,
        new OwnershipConflictError(
          'Another operation on this client is still being delivered. Retry terminal handoff after it settles.',
          'peer-driver-active',
        ),
      );
    } else {
      void sequencer.run(() => handleClientMessage(ws, msg), { handoff: true });
    }
    return;
  }
  // set-agent rides the same serialized chain as prompts so "switch to plan, then send" cannot
  // race the switch behind the prompt it was meant to govern. The handoff sequencer registers the
  // queued operation immediately, so a later handoff waits for it; normal concurrency is unchanged.
  if (msg?.kind === 'prompt' || msg?.kind === 'plan-action' || msg?.kind === 'artifact-interaction' || msg?.kind === 'set-agent') {
    const task = sequencer.run(
      () => handleClientMessage(ws, msg),
      { after: ws.data.sendChain ?? Promise.resolve() },
    );
    ws.data.sendChain = task.then(
      () => undefined,
      () => undefined,
    );
  } else {
    void sequencer.run(() => handleClientMessage(ws, msg));
  }
}

async function handleHistoryPage(ws: ServerWebSocket<WsData>, msg: any): Promise<void> {
  const mc = ws.data.mc;
  if (!mc) return;
  const readMark = pooledHistoryReadMark();
  const clientMessageId = parseClientMessageId(msg?.clientMessageId);
  const send = (event: WireEvent) => sendJson(ws, event);
  if (clientMessageId === '') {
    send({ kind: 'nack', code: 'BAD_CLIENT_MESSAGE_ID', message: 'clientMessageId must be a short ASCII token' });
    return;
  }
  const limit = typeof msg?.limit === 'number' ? msg.limit : 100;
  if (!Number.isFinite(limit) || !Number.isInteger(limit) || limit < 1 || limit > 500) {
    send({
      kind: 'nack',
      code: 'BAD_PARAM',
      message: 'history page limit must be an integer from 1 to 500',
      ...(clientMessageId ? { clientMessageId } : {}),
    });
    return;
  }
  // Revision 28: a page NEWER than its cursor, optionally stopping at `until`. An older broker
  // ignores both fields and answers a backward page, which is why the reply names its direction.
  const rawDirection = msg?.direction;
  if (rawDirection !== undefined && rawDirection !== 'older' && rawDirection !== 'newer') {
    send({
      kind: 'nack',
      code: 'BAD_PARAM',
      message: 'history page direction must be older or newer',
      ...(clientMessageId ? { clientMessageId } : {}),
    });
    return;
  }
  const newer = rawDirection === 'newer';
  if (msg?.until !== undefined && (!newer || typeof msg.until !== 'string')) {
    send({
      kind: 'nack',
      code: 'BAD_PARAM',
      message: 'history page until applies only to a newer page and must be a cursor',
      ...(clientMessageId ? { clientMessageId } : {}),
    });
    return;
  }
  const rawUntil = newer && typeof msg?.until === 'string' ? msg.until : undefined;
  const rawCursor = typeof msg?.cursor === 'string' ? msg.cursor : undefined;
  // A newer page to the end of a history a turn is still writing, or of a snapshot read while one
  // was, stops at the running-turn hold (see runningTurnHoldEnd).
  const loadFrom = (source: HistoryPageCache) => newer
    ? source.loadNewerPage(rawCursor, limit, rawUntil, { artifactMode: ws.data.artifactMode }, {
        holdTrailingText: pooledHistoryCacheHolds(source, mc),
      })
    : source.loadPage(rawCursor, limit, { artifactMode: ws.data.artifactMode });
  const scope = historyPageCacheScope(
    ws.data.tool,
    ws.data.id,
    ws.data.artifactMode,
  );
  const currentSource = await readHistorySourceIdentity(mc.conn);
  if (!currentSource && ws.data.historyPagingUnavailableWithoutIdentity) {
    send({
      kind: 'nack',
      code: 'HISTORY_PAGE_SOURCE_UNVERSIONED',
      message: 'This native history cannot be paged safely without a source revision.',
      ...(clientMessageId ? { clientMessageId } : {}),
    });
    return;
  }
  if (currentSource) {
    ws.data.historyPagingUnavailableWithoutIdentity = false;
  }
  if (
    currentSource
    && ws.data.historyPagingUnavailableSource
    && historySourceStillContainsSnapshot(
      ws.data.historyPagingUnavailableSource,
      currentSource,
    )
  ) {
    send({
      kind: 'nack',
      code: 'HISTORY_PAGE_RESOURCE_LIMIT',
      message: 'This native history exceeds the bounded paging cache.',
      ...(clientMessageId ? { clientMessageId } : {}),
    });
    return;
  }
  if (
    ws.data.historyPagingUnavailableSource
    && currentSource
    && !historySourceStillContainsSnapshot(
      ws.data.historyPagingUnavailableSource,
      currentSource,
    )
  ) {
    ws.data.historyPagingUnavailableSource = undefined;
  }
  if (!currentSource) {
    ws.data.historyPagingUnavailableWithoutIdentity = true;
    send({
      kind: 'nack',
      code: 'HISTORY_PAGE_SOURCE_UNVERSIONED',
      message: 'This native history cannot be paged safely without a source revision.',
      ...(clientMessageId ? { clientMessageId } : {}),
    });
    return;
  }

  /** One place decides how a failed build is reported and whether it sticks. */
  const failBuild = (outcome: Exclude<HistoryPageCacheOutcome, { kind: 'cache' }>): void => {
    if (outcome.kind === 'resource-limit') {
      // Measured overflow of the bounded index. Terminal for this source
      // revision: reparsing it would cost the same and fail the same way.
      ws.data.historyPagingUnavailableSource = currentSource;
      send({
        kind: 'nack',
        code: 'HISTORY_PAGE_RESOURCE_LIMIT',
        message: 'This native history exceeds the bounded paging cache.',
        ...(clientMessageId ? { clientMessageId } : {}),
      });
      return;
    }
    // The source moved while it was being indexed — the ordinary condition for
    // a session that is still writing. Deliberately NO sticky marker: the same
    // socket must be able to retry, and the next attempt reads a newer prefix.
    send({
      kind: 'nack',
      code: 'HISTORY_PAGE_SOURCE_CHANGED',
      message: 'This session was still writing while its history was indexed. Try again.',
      ...(clientMessageId ? { clientMessageId } : {}),
    });
  };

  let cache = historyPageCaches.get(scope, currentSource);
  // A pooled snapshot the session has written past since it was read is an ancestor of the current
  // source, whatever its revision says (see PooledHistoryRead).
  let cacheIsCurrent = (candidate: HistoryPageCache) =>
    sameHistorySourceIdentity(candidate.sourceIdentity, currentSource)
    && !pooledHistoryCacheBehind(candidate, mc);
  // Reserved positions keep their cursor while their payload changes. An ancestor is valid for
  // navigation, but cannot answer a reconnect's single-slot read with the latest result.
  if (cache?.hasPendingToolSlots && !cacheIsCurrent(cache)) cache = undefined;
  if (!cache) {
    const built = await buildCurrentHistoryPageCache({
      scope,
      source: currentSource,
      connection: mc.conn,
      artifactMode: ws.data.artifactMode,
      mc,
    });
    if (built.kind !== 'cache') {
      failBuild(built);
      return;
    }
    cache = built.cache;
  }
  let page = await loadFrom(cache);
  if ('kind' in page) {
    failBuild(page);
    return;
  }
  // A newer page that reached its `until` is complete, whatever the source holds beyond it.
  const reachedUntil = newer && !page.gap && rawUntil !== undefined && page.cursor === rawUntil;
  if (
    pooledSnapshotRefusal(cache, page.gap?.code)
    && cacheIsCurrent(cache)
    && !pooledHistoryReadAfter(cache, readMark)
  ) {
    // A cursor beyond a snapshot of the current revision, or over a row it holds differently, was
    // issued by a later read of that same revision, so the snapshot is behind: rebuild it once,
    // like an ancestor.
    const behind = cache;
    cacheIsCurrent = (candidate) => candidate !== behind
      && sameHistorySourceIdentity(candidate.sourceIdentity, currentSource);
    historyPageCaches.delete(scope);
  }
  if (
    (pooledSnapshotRefusal(cache, page.gap?.code)
      // A newer page that ran off the end of an append ancestor has not reached the current end.
      || (newer && !page.gap && page.endOfHistory && !reachedUntil))
    && !cacheIsCurrent(cache)
  ) {
    // A newer truncated client may hold a boundary beyond an append ancestor
    // that is still valid for older clients. Build the observed current source
    // once, replace the ancestor, then retry the same opaque cursor. The
    // current index continues to validate all unchanged older prefix cursors.
    const ancestor = cache;
    const currentCache = await buildCurrentHistoryPageCache({
      scope,
      source: currentSource,
      connection: mc.conn,
      artifactMode: ws.data.artifactMode,
      mc,
    });
    if (currentCache.kind === 'cache') {
      cache = currentCache.cache;
      page = await loadFrom(cache);
      if ('kind' in page) {
        failBuild(page);
        return;
      }
    } else {
      // A session that is still writing has no exact revision to index, so every rebuild during
      // its turn fails. The ancestor is still an exact prefix of it: a newer page is answered up
      // to the ancestor's end (short of an `until` beyond it), and the rest is read once the
      // source settles.
      let partial: Awaited<ReturnType<typeof loadFrom>> | undefined;
      if (currentCache.kind === 'source-changed' && newer) {
        if (!page.gap) {
          partial = page;
        } else if (rawUntil !== undefined) {
          // The cursor or the `until` lies beyond the ancestor; without the `until` the page
          // stops at the ancestor's end, and the cursor alone is refused as before.
          partial = await ancestor.loadNewerPage(rawCursor, limit, undefined, { artifactMode: ws.data.artifactMode }, {
            holdTrailingText: pooledHistoryCacheHolds(ancestor, mc),
          });
        }
      }
      if (!partial || 'kind' in partial || partial.gap) {
        failBuild(currentCache);
        return;
      }
      page = partial;
    }
  }
  if (newer && !page.gap && page.endOfHistory && !cacheIsCurrent(cache)) {
    // The end of an append ancestor is the end of a snapshot, never of a history that has grown.
    page = { ...page, hasMore: true, endOfHistory: false };
  }
  if (
    newer
    && !page.gap
    && page.hasMore
    && page.messages.length === 0
    && page.cursor !== undefined
    && page.cursor !== rawUntil
    && backwardHistoryCursorBoundary(page.cursor) === backwardHistoryCursorBoundary(rawCursor)
  ) {
    // A newer page that moved neither rows nor its boundary while more history lies beyond it gives
    // the client nothing to insert and the same request to repeat. The snapshot it was read from
    // ends at the cursor while the session writes past it: an append ancestor whose current source
    // could not be read yet, or rows the running turn may still rewrite. They can be read once the
    // session settles, so the client is told to try again rather than handed an empty page.
    send({
      kind: 'nack',
      code: 'HISTORY_PAGE_SOURCE_CHANGED',
      message: 'This session is still writing the history after this position. Try again.',
      ...(clientMessageId ? { clientMessageId } : {}),
    });
    return;
  }
  if (page.gap) {
    send({
      kind: 'nack',
      code: page.gap.code,
      message: page.gap.message,
      ...(clientMessageId ? { clientMessageId } : {}),
    });
    return;
  }
  const referencedPage = refMessages(
    ws.data.tool,
    ws.data.id,
    ws.data.artifactMode,
    (ws.data.compatibility.client?.revision ?? 0) >= 28
      ? page.messages : page.messages.filter((row) => !isPendingToolSlot(row)),
    undefined,
    ws.data.artifactAuthorization,
  );
  send({
    kind: 'history-page',
    messages: referencedPage,
    ...(page.cursor ? { cursor: page.cursor } : {}),
    hasMore: page.hasMore,
    endOfHistory: page.endOfHistory,
    ...(newer ? { direction: 'newer' as const } : {}),
    ...(clientMessageId ? { clientMessageId } : {}),
  });
}

/**
 * Revision 28: one incremental `history` frame from the client's own reconnect position, sent on
 * request while the socket stays attached.
 *
 * A bounded client asks for it when rows it received live have no broker boundary yet: the frame
 * restates the rows persisted since its last frame and names the boundary after them (`cursor` for
 * a reconnect, `endCursor` for paging), so the client can release those rows later and reload them
 * exactly instead of marking them as needing a reconnect. The frame is a bounded PREFIX of what was
 * persisted (never a replacement), and while a turn runs it leaves out the newest rows that turn may
 * still rewrite (see refreshPrefixEnd). It is sent only where the attach would name an end
 * boundary, and never across a history replacement that happened while it was read.
 */
async function handleHistoryRefresh(ws: ServerWebSocket<WsData>, msg: any): Promise<void> {
  const mc = ws.data.mc;
  const client = ws.data.client;
  if (!mc || !client) return;
  const send = (event: WireEvent) => sendJson(ws, event);
  const clientMessageId = parseClientMessageId(msg?.clientMessageId);
  if (!clientMessageId) {
    send({
      kind: 'nack',
      code: 'BAD_CLIENT_MESSAGE_ID',
      message: 'history-refresh requires a short ASCII clientMessageId',
    });
    return;
  }
  const nack = (code: string, message: string): void => {
    send({ kind: 'nack', code, message, clientMessageId });
  };
  const request = historyRefreshRequest(msg, mc);
  if ('code' in request) {
    nack(request.code, request.message);
    return;
  }
  const { limit, since } = request;
  const epoch = mc.historyReplacementEpoch;
  try {
    await answerHistoryRefresh(ws, mc, client, { limit, since, epoch, clientMessageId, nack });
  } catch (error) {
    // Every request is answered: the client waits for this id before it asks again.
    console.error(`${LOG_PREFIX} history refresh failed: ${error instanceof Error ? error.message : String(error)}`);
    nack('HISTORY_PAGE_SOURCE_CHANGED', 'This session history could not be read. Try again.');
  }
}

async function answerHistoryRefresh(
  ws: ServerWebSocket<WsData>,
  mc: ManagedConn,
  client: Client,
  request: {
    limit: number;
    since: string;
    epoch: number;
    clientMessageId: string;
    nack: (code: string, message: string) => void;
  },
): Promise<void> {
  const { limit, since, epoch, clientMessageId, nack } = request;
  const readMark = pooledHistoryReadMark();
  const measure = (message: AgentMessage): number =>
    estimatedClientDecodedBytes(client.historyEgress ? client.historyEgress(message) : message);
  const bound = (cache?: HistoryPageCache) => ({
    max: limit,
    maxDecodedBytes: HISTORY_MAX_DECODED_BYTES,
    measure,
    holdTrailingText: cache ? pooledHistoryCacheHolds(cache, mc) : mc.turnInFlight(),
  });
  const source = await readHistorySourceIdentity(mc.conn);
  if (!source) {
    ws.data.historyPagingUnavailableWithoutIdentity = true;
    nack(
      'HISTORY_PAGE_SOURCE_UNVERSIONED',
      'This native history cannot be paged safely without a source revision.',
    );
    return;
  }
  if (
    ws.data.historyPagingUnavailableSource
    && historySourceStillContainsSnapshot(ws.data.historyPagingUnavailableSource, source)
  ) {
    nack('HISTORY_PAGE_RESOURCE_LIMIT', 'This native history exceeds the bounded paging cache.');
    return;
  }
  const scope = historyPageCacheScope(ws.data.tool, ws.data.id, ws.data.artifactMode);
  let refreshed: HistoryRefresh | HistoryRefreshRefusal;
  if (mc.conn.openHistorySnapshot || typeof mc.conn.captureHistorySnapshot === 'function') {
    const built = await buildCurrentHistoryPageCache({
      scope,
      source,
      connection: mc.conn,
      artifactMode: ws.data.artifactMode,
      mc,
    });
    if (built.kind !== 'cache' || built.cache.kind !== 'indexed') {
      if (built.kind === 'resource-limit') {
        ws.data.historyPagingUnavailableSource = source;
        nack('HISTORY_PAGE_RESOURCE_LIMIT', 'This native history exceeds the bounded paging cache.');
      } else {
        nack(
          'HISTORY_PAGE_SOURCE_CHANGED',
          'This session was still writing while its history was indexed. Try again.',
        );
      }
      return;
    }
    const loaded = await built.cache.loadRefresh(since, bound(built.cache), {
      artifactMode: ws.data.artifactMode,
    });
    if ('kind' in loaded) {
      if (loaded.kind === 'resource-limit') {
        ws.data.historyPagingUnavailableSource = source;
        nack('HISTORY_PAGE_RESOURCE_LIMIT', 'This native history exceeds the bounded paging cache.');
      } else {
        nack(
          'HISTORY_PAGE_SOURCE_CHANGED',
          'This session was still writing while its history was read. Try again.',
        );
      }
      return;
    }
    refreshed = loaded;
  } else {
    let current = await currentGenericRefreshSource({
      scope,
      source,
      connection: mc.conn,
      artifactMode: ws.data.artifactMode,
      mc,
    });
    // A cursor beyond a snapshot pooled before this request under the current revision, or over a
    // row that snapshot holds differently, proves the snapshot is behind (another read of the same
    // revision issued it): read the source once more and answer from that (see
    // pooledSnapshotRefusal).
    if (current.kind === 'cache' && !pooledHistoryReadAfter(current.cache, readMark)) {
      const pooled = current.cache.loadRefresh(since, bound(current.cache));
      if ('gap' in pooled && pooledSnapshotRefusal(current.cache, pooled.gap.code)) {
        current = await currentGenericRefreshSource({
          scope,
          source,
          connection: mc.conn,
          artifactMode: ws.data.artifactMode,
          mc,
          bypassPool: true,
        });
      }
    }
    switch (current.kind) {
      case 'unavailable':
        nack('HISTORY_PAGE_SOURCE_CHANGED', 'Native history is temporarily unavailable. Try again.');
        return;
      case 'unversioned':
        ws.data.historyPagingUnavailableWithoutIdentity = true;
        nack(
          'HISTORY_PAGE_SOURCE_UNVERSIONED',
          'This native history cannot be paged safely without a source revision.',
        );
        return;
      case 'resource-limit':
        if (current.exact) ws.data.historyPagingUnavailableSource = source;
        nack('HISTORY_PAGE_RESOURCE_LIMIT', 'This native history exceeds the bounded paging cache.');
        return;
      case 'moved':
        nack(
          'HISTORY_PAGE_SOURCE_CHANGED',
          'This session was rewritten while its history was read. Try again.',
        );
        return;
      case 'cache':
        refreshed = current.cache.loadRefresh(since, bound(current.cache));
        break;
      case 'appended':
        refreshed = historyRefresh(current.durable, since, bound());
        break;
    }
  }
  if ('gap' in refreshed) {
    nack(refreshed.gap.code, refreshed.gap.message);
    return;
  }
  const delivered = ws.data.mc === mc
    && ws.data.client === client
    && mc.deliverHistoryRefresh(client, epoch, {
      kind: 'history',
      messages: refreshed.messages,
      reset: false,
      cursor: refreshed.cursor,
      endCursor: refreshed.endCursor,
      newerHistory: true,
      clientMessageId,
    });
  if (!delivered) {
    // The socket moved to another owner, or every window was replaced while this read ran: the
    // frame would describe history the client no longer holds.
    nack(
      'HISTORY_PAGE_SOURCE_CHANGED',
      'This session history was replaced while it was read. Try again.',
    );
  }
}

/** Run one client→broker message (prompt/approve/…). Errors are reported, never silently dropped. */
async function handleClientMessage(
  ws: ServerWebSocket<WsData>,
  msg: any,
  preflightError?: unknown,
): Promise<void> {
  const mc = ws.data.mc;
  if (!mc || !msg) return;
  await handleManagedClientMessage(mc, msg, (event) => sendJson(ws, event), {
    lastPromptAt: () => ws.data.lastPromptAt ?? 0,
    setLastPromptAt: (value) => { ws.data.lastPromptAt = value; },
    journalScope: { identity: ws.data.identity, tool: ws.data.tool, sessionId: ws.data.id },
    uploadIdentity: ws.data.uploadIdentity,
    preflightError,
  });
}

/** Shared client-control executor. WebSocket frames and encrypted transport controls both enter here. */
async function handleManagedClientMessage(
  mc: ManagedConn,
  msg: any,
  send: (event: WireEvent) => void,
  promptTiming: {
    lastPromptAt?: () => number;
    setLastPromptAt?: (value: number) => void;
    journalScope?: ProtocolJournalScope;
    uploadIdentity?: string;
    preflightError?: unknown;
  } = {},
): Promise<void> {
  const clientMessageId = parseClientMessageId(msg?.clientMessageId);
  if (clientMessageId === '') {
    send({ kind: 'nack', code: 'BAD_CLIENT_MESSAGE_ID', message: 'clientMessageId must be a short ASCII token' });
    return;
  }
  if ((msg?.kind === 'plan-action' || msg?.kind === 'artifact-interaction' || msg?.kind === 'handoff') && !clientMessageId) {
    send({ kind: 'nack', code: 'BAD_CLIENT_MESSAGE_ID', message: `${msg.kind} requires clientMessageId` });
    return;
  }
  const journalScope = promptTiming.journalScope;
  if (clientMessageId && journalScope) {
    let claim;
    try {
      claim = protocolJournal.claim(journalScope, clientMessageId, String(msg?.kind ?? ''), mutationFingerprint(msg));
    } catch (error) {
      console.error(`${LOG_PREFIX} idempotency journal claim failed: ${String(error)}`);
      send({ kind: 'nack', code: 'CLIENT_MESSAGE_JOURNAL_FULL', message: 'durable idempotency journal is unavailable', clientMessageId });
      return;
    }
    if (claim.status === 'pending') {
      send({ kind: 'ack', ack: 'client-message', clientMessageId, duplicate: true, pending: true });
      return;
    }
    if (claim.status === 'terminal') {
      send({ ...claim.result, duplicate: true });
      return;
    }
    if (claim.status === 'conflict') {
      send({ kind: 'nack', code: 'CLIENT_MESSAGE_ID_CONFLICT', message: 'clientMessageId was already used for a different mutation', clientMessageId });
      return;
    }
    if (claim.status === 'capacity') {
      send({ kind: 'nack', code: 'CLIENT_MESSAGE_JOURNAL_FULL', message: 'idempotency journal has no safe eviction candidate', clientMessageId });
      return;
    }
  }
  let resultForId: WireEvent | undefined;
  /** Set when an accepted prompt's shared-draft clear could not be durably stored (DR1). */
  let draftClearFailed = false;
  /** The shared revision that failed clear left standing, so the sender's retry stays conditional
   *  on the exact record its prompt sent instead of unconditionally emptying whatever is there. */
  let draftClearRevision = 0;
  try {
    if (promptTiming.preflightError !== undefined) {
      throw promptTiming.preflightError;
    }
    // Read-only Observe is enforced at the broker boundary as well as in the UI. Disabled buttons are
    // advisory; crafted WS frames must not mutate a terminal-owned session. Governing contract:
    // docs/architecture/client-ui.md
    // Check the broad mutation gate FIRST: a read-only Observe session (no Drive, no active sync) can do
    // NOTHING, so it must get the "read-only observe session" message — not the answer-only/synced wording,
    // which would mislead the user (and break the contract) by claiming a sync that doesn't exist.
    if (isMutatingClientMessage(msg.kind) && !canMutateSession(mc.conn.info)) {
      throw new Error('read-only observe session: use Drive or active terminal sync before sending input');
    }
    // Then refine for a session that CAN mutate but only answers: a NEW prompt/file/command needs prompt
    // capability — an answer-only synced session (Claude hooks) accepts permission/question answers but
    // cannot inject a live turn, so reject those frames here too (UI also gates).
    if (isPromptClientMessage(msg.kind) && !canPromptSession(mc.conn.info)) {
      throw new Error('this synced session answers prompts and questions only — send new messages in its terminal');
    }
    if (msg.kind === 'handoff') {
      await hub.handoffToTerminal(mc.conn.info.tool, mc.conn.info.id, mc);
    } else {
      if (msg.kind === 'artifact-interaction') {
        const forbiddenEnvelopeFields = [
          'session', 'sessionId', 'tool', 'name', 'path', 'text', 'prompt', 'credentials',
          'permission', 'decision', 'model', 'agent', 'permissionMode',
        ];
        if (forbiddenEnvelopeFields.some((field) => Object.prototype.hasOwnProperty.call(msg, field))) {
          throw new ClientMessagePolicyError(
            'ARTIFACT_INTERACTION_INVALID',
            'artifact interaction contains a forbidden control field',
          );
        }
      }
      const permissionMode = await validateRequestedPermissionMode(
        mc.conn,
        Object.prototype.hasOwnProperty.call(msg, 'permissionMode'),
        msg.permissionMode,
      );
      const model = await validateRequestedModel(
        mc.conn,
        Object.prototype.hasOwnProperty.call(msg, 'model'),
        msg.model,
      );
      const agent = Object.prototype.hasOwnProperty.call(msg, 'agent')
        ? await validateRequestedAgent(mc.conn, msg.agent)
        : undefined;
      if (msg.kind === 'prompt') {
      // space rapid prompts so opencode keeps their order (this runs inside the serialized chain)
      const gap = MIN_PROMPT_GAP_MS - (Date.now() - (promptTiming.lastPromptAt?.() ?? 0));
      if (gap > 0) await new Promise((r) => setTimeout(r, gap));
      promptTiming.setLastPromptAt?.(Date.now());
      const rawFiles = msg.files;
      const hasFiles = Array.isArray(rawFiles) && rawFiles.length > 0;
      if (rawFiles !== undefined && !Array.isArray(rawFiles)) {
        throw new ClientMessagePolicyError('ATTACHMENT_INVALID', 'prompt files must be an array');
      }
      if (hasFiles && !clientMessageId) {
        throw new ClientMessagePolicyError(
          'ATTACHMENT_INVALID',
          'attachment prompts require clientMessageId',
        );
      }
      const backend = registry.get(mc.conn.info.tool);
      if (hasFiles && backend?.capabilities.supportsNativeFileInput !== true) {
        throw new ClientMessagePolicyError(
          'ATTACHMENT_UNSUPPORTED',
          'this adapter does not support prompt attachments',
        );
      }
      if (hasFiles && !mc.conn.info.cwd) {
        throw new ClientMessagePolicyError(
          'ATTACHMENT_UNSUPPORTED',
          'this session mode has no attachment workspace',
        );
      }
      // `images` predates `files` and was forwarded to the adapter unvalidated:
      // nothing but the 32 MiB inbound frame cap stood between a client and an
      // adapter that declares no file input at all. It is bounded here rather
      // than dropped — `PromptInput` is both the wire DTO and the adapter-facing
      // interface, DSH folds broker-staged files into `input.images` as its one
      // policy seam, and removing a DTO field is a structural change this repo
      // requires a revision for. The ceilings are the ones inline `files`
      // already obey, so an adapter sees one policy rather than two.
      assertBoundedPromptImages(msg.images, backend?.capabilities.supportsNativeFileInput === true);
      let prepared;
      try {
        prepared = hasFiles
          ? uploadStaging.preparePromptFiles({
              tool: mc.conn.info.tool,
              sessionId: mc.conn.info.id,
              identity:
                promptTiming.uploadIdentity
                ?? journalScope?.identity
                ?? 'loopback-local',
              clientMessageId: clientMessageId!,
              sessionCwd: mc.conn.info.cwd!,
              files: rawFiles,
            })
          : undefined;
      } catch (error) {
        throw attachmentPolicyError(error);
      }
      try {
        await mc.conn.sendPrompt({
          text: String(msg.text ?? ''),
          images: msg.images,
          files: prepared?.files,
          model, // exact adapter-advertised per-prompt model override
          agent, // exact adapter-advertised per-prompt agent/mode (build/plan)
          permissionMode, // exact adapter-advertised per-prompt approval mode
          clientMessageId: clientMessageId || undefined, // echo correlation: adapters stamp it as clientKey on this send's user echo
        });
      } catch (error) {
        if (prepared) {
          uploadStaging.rollbackPreparedPromptFiles(
            mc.conn.info.tool,
            mc.conn.info.id,
            prepared,
          );
          throw new ClientMessagePolicyError(
            'ATTACHMENT_DELIVERY_FAILED',
            `attachment prompt was rejected: ${String(error)}`,
          );
        }
        throw error;
      }
      if (prepared) {
        uploadStaging.commitPreparedPromptFiles(
          mc.conn.info.tool,
          mc.conn.info.id,
          prepared,
        );
      }
      recordAndBroadcastManagedAppMutation(mc);
      // The shared draft was sent — clear it on every client's composer, but ONLY the draft this
      // sender observed. `draftRevision` is the shared revision the client had adopted (versioned
      // clients always send one, 0 when they hold no shared draft). If another device has typed a
      // newer shared draft since, this prompt never contained it and clearing would erase that
      // device's unsent text, so the clear is skipped. Legacy clients omit the field and keep the
      // historical unconditional clear.
      // `draftUpdateId` covers the send-while-unacknowledged race: the sender's own draft write may
      // have been applied by the frame immediately before this one, so the revision it reported is
      // already stale even though the current shared draft IS this prompt's text.
      // The clear is part of the handoff, not a side effect. If the tombstone could not be durably
      // stored, the prompt still reached the agent — nacking it would be a lie — but the sender must
      // NOT delete its local draft, or a broker restart replays the sent text as an unsent draft on
      // every client. The outcome rides the prompt's own acknowledgement instead.
      // The sent text is the third ownership proof, and the only one that does not depend on
      // revision bookkeeping surviving the round trip. See `clearDraftAfterPrompt`.
      const clearResult = mc.clearDraftAfterPrompt(
        parseDraftBaseRevision(msg.draftRevision),
        parseClientMessageId(msg.draftUpdateId) || undefined,
        String(msg.text ?? ''),
      );
      // `undefined` now means the shared draft is not this prompt's text -- either there is none, or
      // another device has typed something else since. Both are the desired end state for THIS
      // sender. Only a store that refused the write leaves the shared draft holding sent text.
      draftClearFailed = clearResult?.unavailable === true;
      if (draftClearFailed) draftClearRevision = clearResult?.record.revision ?? 0;
    } else if (msg.kind === 'draft') {
      // Multi-client composer sync: relay-only, never touches the agent (hence outside the mutation gate).
      // DR1: versioned writes carry an idempotency `updateId` and the last broker revision the writer
      // observed (`baseRevision`). A stale-base write is REJECTED (never silently overwrites a newer
      // shared draft); the current shared record is returned to that writer only, so it can preserve
      // both versions and offer a resolution. A duplicate updateId gets the current record back
      // without another fan-out. Legacy frames (neither field) keep last-writer-wins.
      const result = mc.setDraft(String(msg.text ?? ''), {
        updateId: parseClientMessageId(msg.updateId) || undefined,
        baseRevision: parseDraftBaseRevision(msg.baseRevision),
      });
      // On `unavailable` (durability failed) send NOTHING: any frame here either echoes the writer's
      // updateId — marking its row clean against a shared copy a restart would lose — or reports a
      // revision it would adopt. Silence keeps the local row dirty and retrying, which is the honest
      // state. The failure is already reported to the operator by the store's persistence hook; a
      // per-keystroke red banner is not the right surface for relay state.
      if (!result.unavailable && (!result.applied || result.duplicate)) {
        send({ kind: 'draft', ...result.record });
      }
    } else if (msg.kind === 'plan-action') {
      const current = mc.currentPlan(msg.planKey);
      const { action, semantic } = validatePlanActionRequest(msg, current);
      const input: PlanActionInput = {
        action,
        planKey: semantic.planKey,
        revision: semantic.revision,
        title: current?.title,
        text: action === 'edit' ? msg.text.trim() : undefined,
        items: current?.items.map((item) => ({
          id: item.id,
          title: item.title,
          status: item.status,
          detail: item.detail,
        })),
        model: msg.model,
        agent: typeof msg.agent === 'string' ? msg.agent : undefined,
        permissionMode,
      };
      if (mc.conn.respondPlan) await mc.conn.respondPlan(input);
      else await mc.conn.sendPrompt({
        text: planActionPrompt(input),
        model: input.model,
        agent: input.agent,
        permissionMode: input.permissionMode,
      });
      recordAndBroadcastManagedAppMutation(mc);
    } else if (msg.kind === 'artifact-interaction') {
      const authorized = artifactStore.authorizeInteraction(
        { tool: mc.conn.info.tool, id: mc.conn.info.id },
        msg.artifactKey,
        msg.interactionRef,
        msg.interaction,
      );
      await mc.conn.sendPrompt({
        text: artifactInteractionPrompt(authorized),
      });
      recordAndBroadcastManagedAppMutation(mc);
    } else if (msg.kind === 'file') {
      // Legacy standalone file clients remain supported, but the receipt is
      // honest: a missing handler, malformed payload, or failed delivery
      // NACKs instead of falling through to the generic ACK below.
      if (!mc.conn.sendFile) {
        throw new ClientMessagePolicyError(
          'ATTACHMENT_UNSUPPORTED',
          'this session has no standalone attachment handler',
        );
      }
      if (!clientMessageId || !mc.conn.info.cwd) {
        throw new ClientMessagePolicyError(
          'ATTACHMENT_INVALID',
          'standalone attachments require clientMessageId and a workspace',
        );
      }
      let prepared;
      try {
        prepared = uploadStaging.preparePromptFiles({
          tool: mc.conn.info.tool,
          sessionId: mc.conn.info.id,
          identity:
            promptTiming.uploadIdentity
            ?? journalScope?.identity
            ?? 'loopback-local',
          clientMessageId,
          sessionCwd: mc.conn.info.cwd,
          files: [{
            name: String(msg.name ?? 'file'),
            mimeType: String(msg.mimeType ?? 'application/octet-stream'),
            data: String(msg.data ?? ''),
            size: typeof msg.size === 'number' ? msg.size : undefined,
          }],
        });
        await mc.conn.sendFile(prepared.files[0]!);
        uploadStaging.commitPreparedPromptFiles(
          mc.conn.info.tool,
          mc.conn.info.id,
          prepared,
        );
        recordAndBroadcastManagedAppMutation(mc);
      } catch (error) {
        if (prepared) {
          uploadStaging.rollbackPreparedPromptFiles(
            mc.conn.info.tool,
            mc.conn.info.id,
            prepared,
          );
        }
        if (error instanceof ClientMessagePolicyError) throw error;
        if (error instanceof UploadError) throw attachmentPolicyError(error);
        throw new ClientMessagePolicyError(
          'ATTACHMENT_DELIVERY_FAILED',
          `standalone attachment was rejected: ${String(error)}`,
        );
      }
    } else if (msg.kind === 'approve') {
      // A mod hold is answered by the broker itself; the answer travels back over the socket and
      // the card closes from the same event. The adapter connection never saw the request.
      // Routed through `mod-client-messages` rather than inline, so the seam suite drives the
      // same three lines the app does instead of reaching around them.
      const modRouted = routeModApprove(
        { service: claudeModService, conn: { tool: mc.conn.info.tool, id: mc.conn.info.id, respondPermission: (requestId, decision) => mc.conn.respondPermission(requestId, decision as never) }, send: (frame) => send(frame as never) },
        { requestId: String(msg.requestId), decision: String(msg.decision) },
      );
      if (!modRouted) {
        await mc.conn.respondPermission(String(msg.requestId), msg.decision);
      }
    } else if (msg.kind === 'answer') {
      // The app sends one array of labels per question; Claude's tool takes `{ [question text]:
      // answer }`, and the conversion happens against the questions the hold carries. It resolves
      // the hold rather than queueing a command: a mod parked on a hold is not parked on its poll
      // leg at the same time, and the old route delivered nothing while telling the user it had.
      const modRouted = routeModAnswer(
        { service: claudeModService, conn: { tool: mc.conn.info.tool, id: mc.conn.info.id, respondPermission: (requestId, decision) => mc.conn.respondPermission(requestId, decision as never) }, send: (frame) => send(frame as never) },
        { requestId: String(msg.requestId), answers: msg.answers ?? [] },
      );
      if (!modRouted) {
        // The adapter selects the native answer transport for this request.
        await mc.conn.answerQuestion?.(String(msg.requestId), msg.answers ?? []);
      }
    } else if (msg.kind === 'reject-question') {
      const modRouted = routeModRejectQuestion(
        { service: claudeModService, conn: { tool: mc.conn.info.tool, id: mc.conn.info.id, respondPermission: (requestId, decision) => mc.conn.respondPermission(requestId, decision as never) }, send: (frame) => send(frame as never) },
        { requestId: String(msg.requestId) },
      );
      if (!modRouted) await mc.conn.rejectQuestion?.(String(msg.requestId));
    } else if (msg.kind === 'command') {
      const commandName = String(msg.name);
      // A connection that runs no commands offers none: acking would tell the sender a command
      // (a crafted Stop on an agent with no interrupt) was delivered when nothing reached the agent.
      if (!mc.conn.runCommand) {
        throw new ControlRefusedError(`this session offers no /${commandName} command`, 'command-unsupported');
      }
      const res = await mc.conn.runCommand(commandName, msg.args, { model, agent, permissionMode });
      if (isAcceptedMutationCommand(commandName, msg.args, res)) {
        recordAndBroadcastManagedAppMutation(mc);
      }
      // Surface requester-facing feedback (e.g. "Reverted last message") so a successful
      // action reads as success, never as a dropped/failed input. Goes only to the actor.
      if (res && res.notice) send({ kind: 'notice', message: res.notice });
      } else if (msg.kind === 'set-agent') {
      // Switch the session's active agent/mode (e.g. opencode build↔plan) WITHOUT starting a turn.
      // Validated against the adapter's advertised agents; fails closed when unsupported. The
      // confirmation the client renders is the adapter's own `sessionInfo{currentAgent}` update —
      // the broker fabricates nothing.
      const agent = await validateRequestedAgent(mc.conn, msg.agent);
      await mc.conn.setAgent!(agent);
        recordAndBroadcastManagedAppMutation(mc);
      }
    }
    if (clientMessageId) {
      resultForId = {
        kind: 'ack',
        ack: 'client-message',
        clientMessageId,
        // Additive and only ever present when it is FALSE: the prompt was accepted, but its shared
        // draft still holds the sent text, so the sender must keep its local row and retry the
        // clear rather than treating the handoff as complete. Older clients ignore the field —
        // they are no worse off than before it existed.
        // `draftRevision` names the exact record the retry may clear. The sender cannot derive it:
        // its own pre-send draft write may have moved the shared revision past what it reported.
        // Without it the retry would be an unconditional empty write, which would erase whatever
        // ANOTHER device typed in the meantime.
        ...(draftClearFailed ? { draftCleared: false, draftRevision: draftClearRevision } : {}),
      };
      send(resultForId);
    }
  } catch (err) {
    const message = String(err);
    if (isOwnershipConflictError(err) && msg?.kind === 'handoff') {
      resultForId = {
        kind: 'nack',
        code: driveAttachRefusalCode(err),
        message,
        ...(clientMessageId ? { clientMessageId } : {}),
      };
      try {
        send(resultForId);
      } catch {
        /* ignore */
      }
    } else if (err instanceof ClientMessagePolicyError || controlRefusalCode(err)) {
      resultForId = {
        kind: 'nack',
        code: err instanceof ClientMessagePolicyError ? err.code : controlRefusalCode(err)!,
        message,
        ...(clientMessageId ? { clientMessageId } : {}),
      };
      try {
        send(resultForId);
      } catch {
        /* ignore */
      }
    } else if (clientMessageId) {
      resultForId = { kind: 'nack', code: 'CLIENT_MESSAGE_FAILED', message, clientMessageId };
      try {
        send(resultForId);
      } catch {
        /* ignore */
      }
    }
    try {
      send({ kind: 'error', message });
    } catch {
      /* ignore */
    }
  } finally {
    if (clientMessageId && resultForId && journalScope && (resultForId.kind === 'ack' || resultForId.kind === 'nack')) {
      try {
        protocolJournal.complete(journalScope, clientMessageId, resultForId as ProtocolTerminalResult);
      } catch (error) {
        console.error(`${LOG_PREFIX} failed to persist terminal client-message outcome: ${String(error)}`);
      }
    }
  }
}

function shortField(value: unknown, max = 1000): string {
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  if (!s) return '';
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

function artifactInteractionPrompt(input: AuthorizedArtifactInteraction): string {
  const artifact = shortField(input.artifact.name || input.artifact.path || input.artifact.artifactKey, 200);
  const interaction = input.interaction;
  const type = shortField(interaction.type || 'interaction', 80);
  const lines = [`User interacted with ${artifact} in ${PRODUCT_IDENTITY.productName}.`, `Interaction type: ${type}`];
  if (interaction.type === 'form-submit') {
    if (interaction.formId) lines.push(`Form: ${shortField(interaction.formId, 160)}`);
    lines.push('Submitted fields:');
    for (const [key, value] of Object.entries(interaction.data)) lines.push(`- ${shortField(key, 120)}: ${shortField(value, 1000)}`);
  } else {
    lines.push(`Action: ${shortField(interaction.action, 160)}`);
    if (interaction.label) lines.push(`Label: ${shortField(interaction.label, 160)}`);
    if ('value' in interaction) lines.push(`Value: ${shortField(interaction.value, 1000)}`);
  }
  return lines.join('\n');
}

function planItemsText(items: PlanActionInput['items']): string {
  if (!items?.length) return '';
  return items
    .map((item, index) => {
      const status = item.status ? ` [${item.status}]` : '';
      const detail = item.detail ? ` — ${item.detail}` : '';
      return `${index + 1}. ${item.title}${status}${detail}`;
    })
    .join('\n');
}

function planActionPrompt(input: PlanActionInput): string {
  const title = input.title?.trim() || 'Plan';
  const items = planItemsText(input.items);
  if (input.action === 'edit') {
    const revised = input.text?.trim() || items;
    return [
      `Plan revised in ${PRODUCT_IDENTITY.productName} for "${title}".`,
      'Use this revised plan as the current plan before continuing.',
      revised ? `\nRevised plan:\n${revised}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }
  if (input.action === 'exit') {
    return [
      `Exit planning mode in ${PRODUCT_IDENTITY.productName} for "${title}".`,
      'Continue in normal execution mode. If your native tool has a plan mode, leave it now.',
    ].join('\n');
  }
  return [
    `Plan approved in ${PRODUCT_IDENTITY.productName} for "${title}".`,
    'Proceed with the plan as written.',
    items ? `\nApproved plan:\n${items}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'private, no-store',
    },
  });

/** Static-file response, gzipped when the client accepts it and the file is a compressible text type
 *  above ~1 KB (app.js ~220 KB → ~60 KB). Otherwise streamed as-is. Compressible responses always carry
 *  `Vary: accept-encoding` (even on the identity branch) so a shared cache never serves the wrong variant. */
async function maybeGzipFile(req: Request | undefined, file: ReturnType<typeof Bun.file>, headers: Headers): Promise<Response> {
  const type = headers.get('content-type') ?? '';
  const compressible = /^(?:text\/|application\/(?:javascript|json)|image\/svg)/.test(type);
  if (compressible) headers.set('vary', 'accept-encoding');
  if (compressible && acceptsGzip(req) && file.size >= 1024) {
    const gz = Bun.gzipSync(new Uint8Array(await file.arrayBuffer()));
    headers.set('content-encoding', 'gzip');
    return new Response(gz, { headers });
  }
  return new Response(file, { headers });
}

function parseFsReadLimit(raw: string | null): number {
  if (!raw) return FS_READ_CAP_BYTES;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed <= 0 || !Number.isFinite(parsed)) throw new FsBrowseError('BAD_PARAM', 'maxBytes must be a positive integer');
  return parsed;
}

function fsTrustGate(): Response | undefined {
  // A reverse proxy connects from loopback, so a TCP peer address cannot prove that the end user is local.
  // HTTP clients are always T2 until a non-forwardable local IPC capability exists.
  if (remoteFilesystemAllowed(undefined, HTTP_WORKSPACE_BROWSING_ENABLED)) return undefined;
  return json({
    ok: false,
    error: 'workspace file browsing is disabled for HTTP clients; enable features.httpWorkspaceBrowsing in local broker configuration',
    code: 'FS_REMOTE_DISABLED',
  }, 403);
}

function parseUploadOffset(headers: Headers): string | null {
  const explicit = headers.get('x-cosyncing-upload-offset');
  if (explicit) return explicit;
  const cr = headers.get('content-range');
  if (!cr) throw new UploadError('BAD_PARAM', 'x-cosyncing-upload-offset is required');
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(cr.trim());
  if (!m) throw new UploadError('BAD_PARAM', 'invalid content-range header');
  return m[1] ?? null;
}

function sessionBrowseErrorResponse(err: unknown): Response {
  if (err instanceof FsBrowseError) {
    const code = err.code;
    if (code === 'NOT_FOUND') return json({ ok: false, error: err.message, code }, 404);
    if (
      code === 'BAD_PARAM' ||
      code === 'PATH_EXT' ||
      code === 'PATH_ESCAPE' ||
      code === 'PATH_SYMLINK' ||
      code === 'NOT_REGULAR_FILE' ||
      code === 'NOT_DIRECTORY' ||
      code === 'NO_CWD'
    ) {
      return json({ ok: false, error: err.message, code }, 400);
    }
    if (code === 'FS_DOWNLOAD_TOO_LARGE') return json({ ok: false, error: err.message, code }, 413);
  }
  return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
}

function uploadErrorResponse(err: unknown): Response {
  if (err instanceof UploadError) {
    return json({ ok: false, error: err.message, code: err.code, ...(err.details ?? {}) }, err.status);
  }
  return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
}

function attachmentPolicyError(err: unknown): ClientMessagePolicyError {
  if (!(err instanceof UploadError)) {
    return new ClientMessagePolicyError('ATTACHMENT_INVALID', String(err));
  }
  switch (err.code) {
    case 'UPLOAD_EXPIRED':
      return new ClientMessagePolicyError('STAGED_ATTACHMENT_EXPIRED', err.message);
    case 'UPLOAD_NOT_FOUND':
      return new ClientMessagePolicyError('STAGED_ATTACHMENT_NOT_FOUND', err.message);
    case 'UPLOAD_SCOPE_MISMATCH':
      return new ClientMessagePolicyError('STAGED_ATTACHMENT_SCOPE_MISMATCH', err.message);
    case 'UPLOAD_TOO_LARGE':
    case 'UPLOAD_CAPACITY':
      return new ClientMessagePolicyError('ATTACHMENT_LIMIT_EXCEEDED', err.message);
    default:
      return new ClientMessagePolicyError('ATTACHMENT_INVALID', err.message);
  }
}

function wakePushErrorResponse(err: unknown): Response {
  if (err instanceof WakePushError) return json({ ok: false, error: err.message, code: err.code }, err.status);
  return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
}

function scheduleErrorResponse(err: unknown, schedule?: ScheduleRecord): Response {
  if (err instanceof ScheduleMutationError) {
    const status = err.code === 'SCHEDULE_NOT_FOUND'
      ? 404
      : err.code === 'SCHEDULE_STALE'
        || err.code === 'SCHEDULE_INVALID_STATE'
        || err.code === 'SCHEDULE_QUOTA_RECOVERY_UNAVAILABLE'
        ? 409
        : 400;
    // Conflicts carry the canonical current row (when it still exists) so a client can reconcile
    // optimistic state without another request.
    return json({ ok: false, error: err.message, code: err.code, ...(schedule ? { schedule } : {}) }, status);
  }
  return json({ ok: false, error: 'could not persist schedule', code: 'PERSISTENCE_FAILED' }, 500);
}

function scheduleInvalid(error: string, code: 'SCHEDULE_INVALID' | 'SCHEDULE_CRON_INVALID' = 'SCHEDULE_INVALID'): Response {
  return json({ ok: false, error, code }, 400);
}

/**
 * Best-effort content type for a workspace path.
 *
 * The suffix is all we have — `/fs/read` and `/fs/download` never sniff bytes for
 * this — so the table is a hint, not an authority, and a client must treat it as
 * one. Source suffixes all resolve to a `text/*` type on purpose: a client that
 * predates this table admits `text/*` wholesale, so widening the guess here takes
 * effect without a client upgrade.
 */
function mimeTypeForPath(path: string): string {
  const name = path.split('/').pop()?.toLowerCase() ?? '';
  const ext = name.match(/\.([a-z0-9]+)$/)?.[1] ?? '';
  switch (ext) {
    case 'html':
      return 'text/html; charset=utf-8';
    case 'txt':
    case 'md':
    case 'log':
      return 'text/plain; charset=utf-8';
    case 'json':
      return 'application/json';
    case 'csv':
      return 'text/csv; charset=utf-8';
    case 'pdf':
      return 'application/pdf';
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'svg':
      return 'image/svg+xml';
    case 'webp':
      return 'image/webp';
    case 'py':
      return 'text/x-python; charset=utf-8';
    case 'dart':
      return 'text/x-dart; charset=utf-8';
    case 'ts':
    case 'tsx':
      return 'text/x-typescript; charset=utf-8';
    case 'js':
    case 'jsx':
      return 'text/javascript; charset=utf-8';
    case 'rs':
      return 'text/x-rust; charset=utf-8';
    case 'go':
      return 'text/x-go; charset=utf-8';
    case 'sh':
    case 'bash':
    case 'zsh':
      return 'text/x-shellscript; charset=utf-8';
    case 'yaml':
    case 'yml':
      return 'text/x-yaml; charset=utf-8';
    case 'toml':
      return 'text/x-toml; charset=utf-8';
    case 'c':
    case 'h':
      return 'text/x-c; charset=utf-8';
    case 'cc':
    case 'cpp':
    case 'hpp':
      return 'text/x-c++; charset=utf-8';
    case 'java':
      return 'text/x-java; charset=utf-8';
    case 'kt':
      return 'text/x-kotlin; charset=utf-8';
    case 'swift':
      return 'text/x-swift; charset=utf-8';
    case 'rb':
      return 'text/x-ruby; charset=utf-8';
    case 'sql':
      return 'text/x-sql; charset=utf-8';
    case 'css':
      return 'text/css; charset=utf-8';
    case 'xml':
      return 'text/xml; charset=utf-8';
    case 'makefile':
      return 'text/x-makefile; charset=utf-8';
    case 'dockerfile':
      return 'text/x-dockerfile; charset=utf-8';
    case 'ini':
    case 'cfg':
    case 'conf':
    case 'env':
    case 'gitignore':
      return 'text/plain; charset=utf-8';
  }
  // The suffix match above needs a dot, so build files that are named rather than
  // suffixed have to be recognised by basename or they stay octet-stream.
  switch (name) {
    case 'makefile':
      return 'text/x-makefile; charset=utf-8';
    case 'dockerfile':
      return 'text/x-dockerfile; charset=utf-8';
  }
  return 'application/octet-stream';
}

class HttpStatusError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function jsonRequestBodyLimit(path: string, method: string): number | undefined {
  if (method !== 'POST' && method !== 'PATCH' && method !== 'PUT') return undefined;
  if (path === '/api/connection/identity-proof') return 4096;
  if (path.startsWith('/api/connection/') || path.startsWith('/api/storage/')) return 64 * 1024;
  if (path === '/api/transport/envelopes' || path === '/api/transport/session-control') return undefined;
  if (/^\/api\/sessions\/[^/]+\/[^/]+\/uploads\/[^/]+$/.test(path) && method === 'PATCH') return undefined;
  if (/^\/api\/transport\/pairings\/[^/]+\/accept$/.test(path)) return PAIRING_ACCEPT_MAX_BYTES;
  if (path === '/api/ws-auth-tickets' || path === '/api/media-preview-tickets') return WS_TICKET_JSON_MAX_BYTES;
  if (path.startsWith('/api/') || path.startsWith('/pi/bridge/') || path.startsWith('/omp/bridge/') || path.startsWith('/claude/hook/')) {
    return ORDINARY_JSON_MAX_BYTES;
  }
  return undefined;
}

async function withBoundedRequestBody(req: Request, maxBytes: number): Promise<Request> {
  const contentLength = req.headers.get('content-length');
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new HttpStatusError(413, `request body exceeds ${maxBytes} bytes`);
  }
  if (!req.body) return req;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* ignore cancellation failures */ }
      throw new HttpStatusError(413, `request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new Request(req.url, {
    method: req.method,
    headers: req.headers,
    body: bytes,
    signal: req.signal,
  });
}

async function readTransportRequestBytes(req: Request): Promise<Uint8Array> {
  const contentLength = req.headers.get('content-length');
  if (contentLength && Number(contentLength) > TRANSPORT_MAX_BYTES) {
    throw new HttpStatusError(413, 'transport envelope too large');
  }
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > TRANSPORT_MAX_BYTES) {
      try {
        await reader.cancel();
      } catch {
        /* ignore cancel failures */
      }
      throw new HttpStatusError(413, 'transport envelope too large');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function readPairingAcceptanceJson(req: Request): Promise<unknown> {
  const contentLength = req.headers.get('content-length');
  if (contentLength && Number(contentLength) > PAIRING_ACCEPT_MAX_BYTES) {
    throw new PairingHttpError(413, 'PAIRING_INVALID_INPUT', 'pairing acceptance body is too large');
  }
  if (!req.body) throw new PairingHttpError(400, 'PAIRING_INVALID_INPUT', 'pairing acceptance body is required');
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > PAIRING_ACCEPT_MAX_BYTES) {
      try { await reader.cancel(); } catch { /* ignore cancellation failures */ }
      throw new PairingHttpError(413, 'PAIRING_INVALID_INPUT', 'pairing acceptance body is too large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new PairingHttpError(400, 'PAIRING_INVALID_INPUT', 'pairing acceptance body must be valid JSON');
  }
}

function attentionWriteBestEffort(operation: Promise<unknown>, label: string): void {
  void operation.catch((error) => {
    console.warn(`${LOG_PREFIX} ${label} attention write failed: ${error instanceof Error ? error.message : String(error)}`);
  });
}

async function readUploadChunkBytes(req: Request): Promise<Uint8Array> {
  const contentLength = req.headers.get('content-length');
  if (contentLength && Number(contentLength) > UPLOAD_CHUNK_MAX_BYTES) {
    throw new UploadError('UPLOAD_TOO_LARGE', `upload chunk exceeds COSYNCING_UPLOAD_CHUNK_MAX_BYTES (${UPLOAD_CHUNK_MAX_BYTES})`, 413);
  }
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > UPLOAD_CHUNK_MAX_BYTES) {
      try {
        await reader.cancel();
      } catch {
        /* ignore cancel failures */
      }
      throw new UploadError('UPLOAD_TOO_LARGE', `upload chunk exceeds COSYNCING_UPLOAD_CHUNK_MAX_BYTES (${UPLOAD_CHUNK_MAX_BYTES})`, 413);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const TRANSPORT_ENVELOPE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;
const TRANSPORT_CHANNEL_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const TRANSPORT_ENDPOINT_PATTERN = /^[A-Za-z0-9._:-]{1,160}$/;

function transportEnvelopeFromRequest(
  req: Request,
  bytes: Uint8Array,
  principal: AuthenticatedPrincipal,
): StoredTransportEnvelope {
  const headers = transportForwardHeaders(req.headers);
  const requestedFrom = req.headers.get('x-cosyncing-from')?.trim() || undefined;
  if (principal.kind === 'peer' && requestedFrom && requestedFrom !== principal.peerId) {
    throw new HttpStatusError(403, 'peer envelope sender does not match authenticated peer');
  }
  const from = principal.kind === 'peer' ? principal.peerId : requestedFrom;
  const to = req.headers.get('x-cosyncing-to')?.trim() || undefined;
  const mailboxToken = req.headers.get('x-cosyncing-to-token')?.trim() || '';
  if (!mailboxToken) throw new HttpStatusError(403, 'recipient mailbox token is required');
  const id = req.headers.get('x-cosyncing-envelope-id')?.trim() || '';
  const channel = req.headers.get('x-cosyncing-channel')?.trim() || '';
  if (!TRANSPORT_ENVELOPE_ID_PATTERN.test(id)) {
    throw new HttpStatusError(400, 'envelope id is invalid');
  }
  if (!TRANSPORT_CHANNEL_PATTERN.test(channel)) {
    throw new HttpStatusError(400, 'envelope channel is invalid');
  }
  if (from && !TRANSPORT_ENDPOINT_PATTERN.test(from)) {
    throw new HttpStatusError(400, 'envelope sender is invalid');
  }
  if (!to || !TRANSPORT_ENDPOINT_PATTERN.test(to)) {
    throw new HttpStatusError(400, 'envelope recipient is invalid');
  }
  const pairedToken = transportPairings.verifyPeerToken(to, mailboxToken);
  if (pairedToken !== 'ok') throw new HttpStatusError(403, 'recipient mailbox token is not paired');
  return {
    id,
    channel,
    bytes,
    expiresAt: Date.now() + TRANSPORT_MAILBOX_TTL_MS,
    mailboxTokenHash: transportMailboxTokenHash(mailboxToken),
    queuedBy: artifactAuthorization(principal).principalId,
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(Object.keys(headers).length ? { headers } : {}),
  };
}

function transportForwardHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of headers.entries()) {
    if (key.startsWith('x-cosyncing-wire-')) out[key] = value;
  }
  return out;
}

function transportEnvelopeJson(envelope: StoredTransportEnvelope): Record<string, unknown> {
  return {
    id: envelope.id,
    channel: envelope.channel,
    ...(envelope.from ? { from: envelope.from } : {}),
    ...(envelope.to ? { to: envelope.to } : {}),
    ...(envelope.headers ? { headers: envelope.headers } : {}),
    bytes: Buffer.from(envelope.bytes).toString('base64url'),
  };
}

function storedTransportEnvelopeToWire(envelope: StoredTransportEnvelope): TransportEnvelope {
  return {
    id: envelope.id,
    channel: envelope.channel,
    ...(envelope.from ? { from: envelope.from } : {}),
    ...(envelope.to ? { to: envelope.to } : {}),
    ...(envelope.headers ? { headers: envelope.headers } : {}),
    bytes: envelope.bytes,
  };
}

function replayCacheForTransportPeer(peerId: string): MemoryReplayCache {
  let cache = transportControlReplayCaches.get(peerId);
  if (!cache) {
    cache = new MemoryReplayCache({ maxEntries: 2000, ttlMs: TRANSPORT_MAILBOX_TTL_MS });
    transportControlReplayCaches.set(peerId, cache);
  }
  return cache;
}

function normalizeTransportControlPayload(payload: any): { tool: string; sessionId: string; mode?: string; message: any } {
  const tool = typeof payload?.tool === 'string' ? payload.tool.trim() : '';
  const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : '';
  const mode = typeof payload?.mode === 'string' ? payload.mode.trim() : undefined;
  const kind = typeof payload?.kind === 'string' ? payload.kind.trim() : '';
  if (!tool || !sessionId) throw new HttpStatusError(400, 'transport session-control requires tool and sessionId');
  if (!['approve', 'answer', 'reject-question', 'plan-action'].includes(kind)) {
    throw new HttpStatusError(400, 'transport session-control kind must be approve, answer, reject-question, or plan-action');
  }
  const { tool: _tool, sessionId: _sessionId, mode: _mode, ...message } = payload;
  return { tool, sessionId, ...(mode ? { mode } : {}), message: { ...message, kind } };
}

function statusForTransportOpenError(err: unknown): number {
  const msg = err instanceof Error ? err.message : String(err);
  if (/replay/i.test(msg)) return 409;
  if (/sender identity|not trusted|trusted sender/i.test(msg)) return 403;
  return 400;
}

function transportMailboxTokenHash(token: string): string {
  return tokenHash(token);
}

function pruneTransportMailbox(peer: string): StoredTransportEnvelope[] {
  const now = Date.now();
  const pruned = (transportMailboxes.get(peer) ?? []).filter((envelope) => envelope.expiresAt > now);
  if (pruned.length) transportMailboxes.set(peer, pruned);
  else transportMailboxes.delete(peer);
  return pruned;
}

function sweepTransportMailboxes(): void {
  for (const peer of [...transportMailboxes.keys()]) pruneTransportMailbox(peer);
}

function transportMailboxCapacityError(envelope: StoredTransportEnvelope): string | undefined {
  sweepTransportMailboxes();
  if (!transportMailboxes.has(envelope.to!)
    && transportMailboxes.size >= TRANSPORT_MAILBOX_COUNT_MAX) {
    return 'transport mailbox count limit reached';
  }
  let totalCount = 0;
  let totalBytes = 0;
  let principalCount = 0;
  let principalBytes = 0;
  for (const mailbox of transportMailboxes.values()) {
    for (const stored of mailbox) {
      totalCount += 1;
      totalBytes += stored.bytes.byteLength;
      if (stored.queuedBy === envelope.queuedBy) {
        principalCount += 1;
        principalBytes += stored.bytes.byteLength;
      }
    }
  }
  if (totalCount >= TRANSPORT_ENVELOPE_COUNT_MAX) return 'transport envelope count limit reached';
  if (totalBytes + envelope.bytes.byteLength > TRANSPORT_MAILBOX_BYTES_MAX) {
    return 'transport mailbox byte limit reached';
  }
  if (principalCount >= TRANSPORT_PRINCIPAL_ENVELOPE_MAX) {
    return 'transport principal envelope limit reached';
  }
  if (principalBytes + envelope.bytes.byteLength > TRANSPORT_PRINCIPAL_BYTES_MAX) {
    return 'transport principal byte limit reached';
  }
  return undefined;
}

async function fetchTokdashUsage(): Promise<Response> {
  let baseUrl: string;
  return tokdash.read(async (url) => {
    baseUrl = url;
    for (const path of TOKDASH_USAGE_PATHS) {
      try {
        const res = await fetch(`${url}${path}`, { signal: AbortSignal.timeout(2500), redirect: 'error' });
        if (!res.ok) continue;
        return json({ ok: true, baseUrl, endpoint: path, data: await res.json() });
      } catch {
        /* Try the next likely Tokdash endpoint. */
      }
    }
    throw new Error('Tokdash usage API unavailable');
  }).catch(() => json({ ok: false, baseUrl, checked: TOKDASH_USAGE_PATHS, error: 'Tokdash usage API unavailable' }, 502));
}

// Legacy derived label, kept only for /api/health back-compat. The persisted, user-facing concept is now
// per-agent AgentSyncEnablement (setup-state.ts, D28) — there is no global control-mode "preference" type,
// and the `/api/broker/control-mode` picker endpoint is deleted (D17).
type ControlModeLabel = 'observe-drive' | 'true-sync-terminal';

function brokerControlModeState(): { controlMode: ControlModeLabel; codexSyncServer: boolean } {
  const codexSyncServer = process.env.COSYNCING_CODEX_SYNC_SERVER === '1';
  return {
    controlMode: codexSyncServer ? 'true-sync-terminal' : 'observe-drive',
    codexSyncServer,
  };
}

// The codexSync target of an in-flight restart (undefined = none scheduled). Boolean, because the
// restart machinery is now driven by the per-agent Codex enabler, not a global mode string (FU-3/D17).
// When a restart is armed, `restartScheduledFor` holds the LATEST desired COSYNCING_CODEX_SYNC_SERVER target;
// a counter-toggle inside the 100ms window UPDATES it (latest-wins) and the armed timer reads it at fire
// time, so the relaunched broker can never diverge from the just-persisted setup-state.json (the race the
// adversarial review caught). `undefined` = no restart armed.
let restartScheduledFor: boolean | undefined;

function scheduleBrokerRestart(): {
  controlMode: ControlModeLabel;
  codexSyncServer: boolean;
  restartRequired: boolean;
  restartScheduled: boolean;
  dryRun: boolean;
  service: BrokerServiceBoundary;
} {
  const current = brokerControlModeState();
  const dryRun = process.env.COSYNCING_RESTART_DRY_RUN === '1';
  if (!dryRun) {
    // Generic restart keeps the current codex-sync target (no change); arm the relaunch timer once.
    // Only SEED the target when none is armed (??=): a concurrent Codex-sync toggle may have already armed
    // a DIFFERENT latest-wins target, and a generic restart must not clobber it back to the stale live env
    // — that would relaunch with sync diverging from the just-persisted setup-state.json (FU-3 invariant).
    restartScheduledFor ??= current.codexSyncServer;
    scheduleRelaunchOnce();
  }
  return {
    ...current,
    restartRequired: true,
    restartScheduled: !dryRun,
    dryRun,
    service: SERVICE_BOUNDARY,
  };
}

// Arm the relaunch timer at most once; the timer reads the LATEST `restartScheduledFor` when it fires.
let relaunchTimerArmed = false;
let relaunchTimer: ReturnType<typeof setTimeout> | undefined;
let replacementCancelled = false;
function scheduleRelaunchOnce(): void {
  if (relaunchTimerArmed) return;
  relaunchTimerArmed = true;
  relaunchTimer = setTimeout(() => {
    relaunchTimer = undefined;
    if (shuttingDown || replacementCancelled) return;
    void (SERVICE_BOUNDARY.managed ? exitForServiceManagerRestart() : relaunchBrokerForControlMode());
  }, 100);
}

// Retained restart machinery (D17), repointed to the per-agent Codex enabler (FU-3): toggling Codex
// sync ON/OFF against an ALREADY-RUNNING broker needs a one-time restart, because codexCapabilities()
// captures COSYNCING_CODEX_SYNC_SERVER at construction. Fresh onboarding sets the env pre-start (see the
// FU-3 block near the top), so the common path never reaches here.
function scheduleBrokerControlModeRestart(codexSyncEnabled: boolean): {
  controlMode: ControlModeLabel;
  codexSyncServer: boolean;
  restartRequired: boolean;
  restartScheduled: boolean;
  dryRun: boolean;
  service: BrokerServiceBoundary;
} {
  const controlMode: ControlModeLabel = codexSyncEnabled ? 'true-sync-terminal' : 'observe-drive';
  const current = brokerControlModeState();
  const dryRun = process.env.COSYNCING_RESTART_DRY_RUN === '1';
  // A restart is needed if the FINAL desired target differs from the live env. If a restart is already
  // armed, the in-flight target is what will actually take effect, so re-arm it to THIS (latest) value.
  const restartRequired = current.codexSyncServer !== codexSyncEnabled;
  if (dryRun) {
    return {
      controlMode,
      codexSyncServer: codexSyncEnabled,
      restartRequired,
      restartScheduled: false,
      dryRun: true,
      service: SERVICE_BOUNDARY,
    };
  }
  if (restartRequired || restartScheduledFor !== undefined) {
    // Latest-wins: always record the most recent desired target (matches the just-persisted setup-state),
    // then arm the relaunch timer once. If a counter-toggle made desired === live, the relaunch becomes a
    // harmless same-target restart rather than a divergence.
    restartScheduledFor = codexSyncEnabled;
    scheduleRelaunchOnce();
  }
  // Report whether a relaunch was ACTUALLY armed: when the desired target already matches the live env and
  // nothing was previously armed, the if-block above is skipped (no timer) — restartScheduled must then be
  // false, not a hard-coded true (the panel reads this field).
  const scheduled = restartScheduledFor !== undefined;
  return {
    controlMode,
    codexSyncServer: codexSyncEnabled,
    restartRequired: restartRequired || scheduled,
    restartScheduled: scheduled,
    dryRun: false,
    service: SERVICE_BOUNDARY,
  };
}

async function exitForServiceManagerRestart(): Promise<void> {
  console.log(`${LOG_PREFIX} handing restart to ${SERVICE_BOUNDARY.provider}`);
  await shutdownBroker(`${SERVICE_BOUNDARY.provider}-restart`);
  process.exit(SERVICE_RESTART_EXIT_CODE);
}

async function relaunchBrokerForControlMode(): Promise<void> {
  const cmd = brokerRelaunchCommand({
    identity: APPLICATION_IDENTITY,
    argv: process.argv,
  });
  // Tear down the broker-owned opencode serve (D20) and WAIT for it to exit BEFORE we stop the listener +
  // spawn the replacement, so the replacement re-launches a fresh one instead of colliding with — or
  // silently adopting then leaking — a still-dying old child (the restart race the review caught).
  await stopManagedOpencodeServe();
  if (shuttingDown || replacementCancelled) return;
  try {
    server?.stop(true);
  } catch (err) {
    console.error(`${LOG_PREFIX} failed to stop listener before restart: ${String(err)}`);
  }
  await shutdownBroker('restart');
  if (replacementCancelled) return;
  // Read the LATEST desired target AFTER stopping the listener — never a value captured at the top. The
  // listener stays up through the (up-to-2s) opencode teardown await above, so a counter-toggle can still
  // update restartScheduledFor until server.stop(true). Reading it HERE preserves latest-wins: once the
  // listener is down no further toggle can land, so the relaunched broker's env can never diverge from the
  // just-persisted setup-state.json. Fall back to the live env for a generic restart that armed without a
  // codex-sync change.
  const codexSyncEnabled = restartScheduledFor ?? brokerControlModeState().codexSyncServer;
  const env: Record<string, string | undefined> = {
    ...process.env,
    COSYNCING_CODEX_SYNC_SERVER: codexSyncEnabled ? '1' : '0',
  };
  console.log(
    `${LOG_PREFIX} restarting broker for codexSync=${codexSyncEnabled} (COSYNCING_CODEX_SYNC_SERVER=${env.COSYNCING_CODEX_SYNC_SERVER})`,
  );
  setTimeout(() => {
    try {
      const child = Bun.spawn(cmd, {
        cwd: process.cwd(),
        env,
        detached: true,
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
      });
      child.unref();
    } catch (err) {
      console.error(`${LOG_PREFIX} failed to spawn replacement broker: ${String(err)}`);
    } finally {
      setTimeout(() => process.exit(0), 50);
    }
  }, 150);
}

function statusRank(s: SessionInfo): number {
  // most actionable first: needs-input (blocked on you) → working → idle
  return s.status === 'needs-input' ? 0 : s.status === 'working' ? 1 : 2;
}

/** Resolve `rel` under `baseDir` and refuse anything that escapes it. Resolves the joined path and
 *  requires the result to stay under the resolved base, which blocks `..`, absolute paths, and (once
 *  decoded) encoded traversal alike. Returns the absolute on-disk path, or null when the request tries
 *  to escape the dir. */
function resolveUnder(baseDir: string, rel: string): string | null {
  const base = resolve(baseDir);
  const abs = resolve(base, rel);
  const within = relative(base, abs);
  return within !== '..' && !within.startsWith('..' + sep) && !isAbsolute(within) ? abs : null;
}

/** A request looks like a static ASSET (vs. a client-side NAVIGATION) when its last path segment has a
 *  file extension — e.g. `foo.js` / `x.wasm` are assets, `sessions/123` is a navigation. Drives the SPA
 *  fallback: a missing asset is a real 404, a missing navigation loads index.html. */
function hasFileExtension(rel: string): boolean {
  return rel.slice(rel.lastIndexOf('/') + 1).includes('.');
}

/** Stamp cross-origin-isolation headers on a /cosy/ response when COSYNCING_WEB_COI is on (see WEB_COI).
 *  COOP+COEP unlock SharedArrayBuffer; CORP `same-origin` lets our own same-origin assets pass require-corp. */
function applyCoi(headers: Headers): Headers {
  if (WEB_COI) {
    headers.set('cross-origin-opener-policy', 'same-origin');
    headers.set('cross-origin-embedder-policy', 'require-corp');
    headers.set('cross-origin-resource-policy', 'same-origin');
  }
  return headers;
}

/** The authenticated web shell must never be embedded by an unrelated origin. */
function applyFlutterShellSecurity(headers: Headers): Headers {
  headers.set('content-security-policy', "frame-ancestors 'none'");
  headers.set('x-frame-options', 'DENY');
  return headers;
}

/** Flutter shell files that must never be cached, because each carries build identity rather than
 *  content-addressed payload. See the rationale where these are applied in {@link serveFlutter}. */
const FLUTTER_UNCACHED_SHELL_FILES: ReadonlySet<string> = new Set([
  'index.html',
  'flutter_bootstrap.js',
  'flutter_service_worker.js',
  'version.json',
]);

/** Serve the Flutter web build (mounted at /cosy/) with SPA fallback and path-traversal hardening.
 *  `rawRel` is the request path with the `/cosy/` prefix already stripped ('' means the index). */
async function serveFlutter(rawRel: string): Promise<Response> {
  const indexPath = resolve(COSYNCING_WEB_DIR, 'index.html');
  // "Not built" grace: the Flutter build is produced under apps/client and may simply be absent. Never
  // crash — return a clear 404 so the broker still serves everything else normally.
  //
  // Two different people read this page. On a source run it is a developer who skipped the build step and
  // needs the command. On a packaged install it is whoever opened the URL the outro printed, and telling
  // them to "run the monorepo client web build with --base-href /cosy/" is a maintainer's note leaking into
  // an end user's browser — observed on a physical npm install (2026-08-05). The npm tarball routinely ships
  // without the web sidecar, so this is the ORDINARY packaged answer, not an error state, and it says the
  // one thing that actually gets that person to a working client.
  if (!(await Bun.file(indexPath).exists())) {
    return new Response(
      BUILD_INFO.packaged
        ? `${PRODUCT_IDENTITY.productName} is running, but this build includes no web app.\n`
          + `Run \`${PRODUCT_IDENTITY.primaryBinary} pair\` and scan the QR to pair a client.\n`
        : 'Flutter web build not found — run the monorepo client web build with --base-href /cosy/',
      { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } },
    );
  }
  let rel = rawRel === '' ? 'index.html' : rawRel;
  // Decode percent-escapes first so an encoded traversal (`..%2f..`) is caught by the resolved-prefix
  // check below rather than sneaking through as an opaque single filename.
  try { rel = decodeURIComponent(rel); } catch { return new Response('bad path', { status: 400 }); }
  const abs = resolveUnder(COSYNCING_WEB_DIR, rel);
  if (!abs) return new Response('bad path', { status: 400 });
  const file = Bun.file(abs);
  if (await file.exists()) {
    const headers = new Headers();
    if (file.type) headers.set('content-type', file.type);
    // Flutter web content-hashes NOTHING, so a cached shell serves stale code forever after a rebuild.
    // The load-bearing file is flutter_bootstrap.js: it carries `serviceWorkerVersion`, and it is the ONLY
    // signal by which the service worker learns a new build exists. Cached, the worker keeps serving the
    // previous main.dart.js from its own cache and a plain refresh never recovers — the user sees code
    // that no longer exists on disk (observed 2026-07-19: a rebuilt mount kept rendering the old bundle
    // until the site data was cleared; an incognito window showed the new one).
    //
    // Keeping these four uncached restores Flutter's intended update path: the worker re-reads the version
    // each load and re-fetches the app itself, so main.dart.js does NOT need `no-store` here and is not
    // re-downloaded on every page load.
    if (FLUTTER_UNCACHED_SHELL_FILES.has(rel)) headers.set('cache-control', 'no-store');
    if (rel === 'index.html') applyFlutterShellSecurity(headers);
    return new Response(file, { headers: applyCoi(headers) });
  }
  // SPA fallback: a missing NAVIGATION (no file extension, e.g. a deep-linked `sessions/123` refresh)
  // returns index.html so the client router can take over; a missing ASSET (has an extension) is a 404.
  if (hasFileExtension(rel)) return new Response('Not found', { status: 404 });
  const index = Bun.file(indexPath);
  const headers = new Headers();
  if (index.type) headers.set('content-type', index.type);
  headers.set('cache-control', 'no-store');
  applyFlutterShellSecurity(headers);
  return new Response(index, { headers: applyCoi(headers) });
}

// Fail-closed at boot on an unsafe R2 registry: a session-mutating action bound to the weak
// `session-timestamp` revision is refused before we listen (maintainer Decision #2, 2026-07-08).
assertR2ActionsSafe();

server = Bun.serve<WsData>({
  port: PORT,
  hostname: LISTEN_HOST,
  idleTimeout: 240,
  development: false,
  fetch: withServerRouteOrigins(serverRoutes, withJsonCompression<WsData>(async (req, srv) => {
    const url = new URL(req.url);
    let path = url.pathname;
    const principal = authenticatedPrincipal(req, path);

    // Native media elements cannot attach broker headers. The URL is a revocable,
    // media-only capability, never a shared credential or an arbitrary URL proxy.
    const mediaPreview = path.match(/^\/api\/media-previews\/([A-Za-z0-9_-]{43})$/);
    if (mediaPreview && ['GET', 'HEAD', 'DELETE', 'OPTIONS'].includes(req.method)) {
      const binding = mediaPreviewTickets.get(mediaPreview[1]!);
      if (binding && req.method === 'DELETE') mediaPreviewTickets.revoke(mediaPreview[1]!);
      const response = !binding ? new Response('Preview expired', { status: 403 })
        : ['DELETE', 'OPTIONS'].includes(req.method) ? new Response(null, { status: 204 })
        : await serveMediaPreview(binding, req, () => srv.requestIP(req) !== null);
      response.headers.set('access-control-allow-origin', '*');
      response.headers.set('access-control-allow-methods', 'GET, HEAD, DELETE, OPTIONS');
      response.headers.set('access-control-allow-headers', 'Range, If-Range');
      response.headers.set('access-control-expose-headers', 'Content-Length, Content-Range, Accept-Ranges, ETag');
      response.headers.set('cross-origin-resource-policy', 'cross-origin');
      return response;
    }

    // Packaged v1 has no Claude hook surface. Return absence before authentication so an inherited shared
    // token cannot turn the intentionally missing routes into a misleading 401-discoverable feature.
    if (BUILD_INFO.packaged && (path === '/api/claude/hooks' || path.startsWith('/claude/hook/'))) {
      return new Response('Not found', { status: 404 });
    }

    // Default-deny the data-bearing API. Reverse proxies make loopback the normal TCP source for remote
    // clients, so neither the peer address nor a forwarded header is authorization evidence. The only public
    // API routes are minimal health and one-use pairing acceptance. Artifact URLs additionally require the
    // active principal they were signed for. Source-only tokenless runs retain their loopback baseline.
    const isPairingAccept = /^\/api\/transport\/pairings\/[^/]+\/accept$/.test(path) && req.method === 'POST';
    const isWsTicketUpgrade = /^\/api\/sessions\/[^/]+\/[^/]+\/stream$/.test(path)
      && req.method === 'GET'
      && !!url.searchParams.get('wsAuthTicket');
    const isPublicApiRequest = (path === '/api/health' && (req.method === 'GET' || req.method === 'HEAD'))
      || isPairingAccept
      || (path === '/api/connection/identity-proof' && req.method === 'POST')
      || (path === '/api/connection/check/ws' && req.method === 'GET' && !!url.searchParams.get('wsAuthTicket'))
      || isWsTicketUpgrade;
    const isApiRequest = path.startsWith('/api/');
    const isPiIntegrationRoute = path.startsWith('/pi/bridge/');
    const isOmpIntegrationRoute = path.startsWith('/omp/bridge/');
    const isResumeStream = url.searchParams.get('mode') === 'resume'
      && /^\/api\/sessions\/[^/]+\/[^/]+\/stream$/.test(path);
    if (
      !principal &&
      (
        (isApiRequest && !isPublicApiRequest) ||
        path.startsWith('/claude/hook/') ||
        path.startsWith('/pi/bridge/') ||
        path.startsWith('/omp/bridge/')
      )
    ) {
      const incidentKey = authFailureAttention.recordFailure();
      if (incidentKey) {
        attentionWriteBestEffort(attentionService.upsertEvent({
          dedupeKey: incidentKey,
          kind: 'security-alert',
          state: 'resolved',
          severity: 'action-required',
          title: 'Repeated broker authentication failures',
          summary: 'Several requests failed broker authentication in a short period.',
          action: { kind: 'open-attention-inbox' },
          presentationRevision: 1,
          presentationStage: 'immediate',
        }), 'authentication-failure');
      }
      return isResumeStream
        ? json({ ok: false, code: 'RESUME_AUTH_REQUIRED', error: 'authenticated credential required for Drive resume' }, 401)
        : isPiIntegrationRoute
        ? json({ ok: false, code: 'PI_INTEGRATION_AUTH_REQUIRED', error: 'Pi integration authentication required' }, 401)
        : isOmpIntegrationRoute
        // No omp-specific code: adding one would move BROKER_CONTRACT_SURFACE_HASH (errorCodes is a
        // hash input) and force a contract revision. AUTH_REQUIRED is registered and route-accurate.
        ? json({ ok: false, code: 'AUTH_REQUIRED', error: 'omp integration authentication required' }, 401)
        : new Response('unauthorized', { status: 401 });
    }

    if (principal) {
      const denied = requestAuthorizationDenied(principal, path, req.method);
      if (denied) return denied;
    }
    path = listedSessionPath(path);

    const jsonBodyLimit = jsonRequestBodyLimit(path, req.method);
    if (jsonBodyLimit !== undefined) {
      try {
        req = await withBoundedRequestBody(req, jsonBodyLimit);
      } catch (error) {
        if (error instanceof HttpStatusError) {
          if (/^\/(pi|omp)\/bridge\//.test(path)) console.warn(`${LOG_PREFIX} ${path} rejected: HTTP ${error.status} (request body limit)`);
          return json({ ok: false, code: 'BAD_PARAM', error: error.message }, error.status);
        }
        throw error;
      }
    }

    let decodedBridgeBody: any;
    if (req.method === 'POST' && /^\/(pi|omp)\/bridge\/(hello|events)$/.test(path) && req.headers.get('x-cosyncing-bridge-transfer') === '1') {
      try {
        const part: any = await req.json().catch(() => ({}));
        const registry = path.startsWith('/omp/') ? ompBridge : piBridge;
        if (registry.isClosed(part?.bridgeChunk?.epoch)) return json({ error: 'closed bridge generation' }, 410);
        const assembled = piBridgePayloads.accept(path, part);
        registry.touchEpoch(part?.bridgeChunk?.epoch);
        if (assembled.pending) return json({ ok: true, pending: true });
        decodedBridgeBody = assembled.body;
      } catch (error) {
        if (!(error instanceof PiBridgePayloadError)) throw error;
        console.warn(`${LOG_PREFIX} ${path} rejected: HTTP ${error.status} (${error.message})`);
        return json({ ok: false, code: 'BAD_PARAM', error: error.message }, error.status);
      }
    }

    if (path === '/api/storage' || path.startsWith('/api/storage/')) {
      if (principal?.kind !== 'owner') return json({ error: 'Owner access required for server storage' }, 403);
      const caller = artifactAuthorization(principal).principalId;
      try {
        if (path === '/api/storage' && req.method === 'GET') {
          const inventory = storageManagement.latest();
          return inventory ? json(inventory) : json({
            capability: 'storage-v1', code: 'NO_INVENTORY', error: 'Refresh storage to measure usage',
          }, 404);
        }
        if (path === '/api/storage/scans' && req.method === 'POST') {
          return json(storageManagement.startScan(), 202);
        }
        const scan = path.match(/^\/api\/storage\/scans\/([^/]+)$/);
        if (scan && req.method === 'GET') {
          return json(await storageManagement.waitForScan(scan[1]!, Number(url.searchParams.get('waitMs') ?? 0)));
        }
        if (path === '/api/storage/items' && req.method === 'GET') {
          return json(storageManagement.items(caller, url.searchParams.get('inventoryId') ?? '', {
            category: url.searchParams.get('category') ?? undefined,
            olderThanDays: Number(url.searchParams.get('olderThanDays') ?? 0),
            search: url.searchParams.get('search') ?? undefined,
            sort: url.searchParams.get('sort') ?? undefined,
            cursor: url.searchParams.get('cursor') ?? undefined,
            limit: Number(url.searchParams.get('limit') ?? 100),
            failedJob: url.searchParams.get('failedJob') ?? undefined,
          }));
        }
        if (path === '/api/storage/cleanup-plans' && req.method === 'POST') {
          return json(storageManagement.plan(caller, await req.json() as any), 201);
        }
        if (path === '/api/storage/cleanup-jobs' && req.method === 'POST') {
          const body = await req.json() as any;
          return json(storageManagement.accept(caller, body?.planId, body?.idempotencyKey), 202);
        }
        const cancelJob = path.match(/^\/api\/storage\/cleanup-jobs\/([^/]+)\/cancel$/);
        if (cancelJob && req.method === 'POST') {
          return json(storageManagement.cancel(caller, cancelJob[1]!));
        }
        const job = path.match(/^\/api\/storage\/cleanup-jobs\/([^/]+)$/);
        if (job && req.method === 'GET') {
          return json({
            ...await storageManagement.waitForJob(caller, job[1]!, Number(url.searchParams.get('waitMs') ?? 0)),
            outcomes: storageManagement.outcomes(caller, job[1]!, Number(url.searchParams.get('offset') ?? 0)),
          });
        }
        return json({ error: 'Storage operation not found' }, 404);
      } catch (error) {
        if (error instanceof StorageOperationError) return json({ code: error.code, error: error.message }, error.status);
        return json({ code: 'STORAGE_UNAVAILABLE', error: 'Storage operation could not be completed' }, 503);
      }
    }

    if (path === '/api/connection/identity-proof' && req.method === 'POST') {
      try { return Response.json(await serverRoutes.proof(await req.json()), { headers: { 'cache-control': 'no-store' } }); }
      catch (error) { return json({ code: 'BAD_PARAM', error: error instanceof Error ? error.message : 'Invalid challenge' }, error instanceof RouteProofError ? error.status : 400); }
    }
    if (path === '/api/connection/configuration' && (req.method === 'GET' || req.method === 'POST')) {
      if (principal?.kind !== 'owner') return json({ error: 'Owner access required' }, 403);
      try { return json(req.method === 'GET' ? serverRoutes.configuration() : serverRoutes.configure(await req.json())); }
      catch { return json({ code: 'BAD_PARAM', error: 'Invalid or stale route configuration' }, 400); }
    }
    if (path === '/api/connection/check' && req.method === 'GET') {
      if (!principal || principal.kind === 'integration') return json({ error: 'Broker principal required' }, 403);
      return Response.json(connectionCheck(principal), { headers: { 'cache-control': 'no-store' } });
    }
    if (path === '/api/connection/check/ws' && req.method === 'GET') {
      const binding = wsAuthTickets.consume(url.searchParams.get('wsAuthTicket') ?? '', '', '', {
        targetOrigin: url.origin, clientOrigin: req.headers.get('origin') ?? undefined, audience: 'connection-check',
      });
      if (!binding) return json({ code: 'AUTH_REQUIRED', error: 'Valid connection-check ticket required' }, 401);
      const caller = principalFromWsTicket(binding.principal);
      if (caller.kind === 'peer' && (!transportPairings.isPeerGenerationActive(caller.peerId, caller.authGeneration)
        || !caller.roles.has('observe'))) return json({ error: 'Peer credential revoked or Observe unavailable' }, 403);
      const parsed = parseWsClientContract(new URLSearchParams(binding.params));
      if (parsed.error) return json({ code: 'BAD_PARAM', error: parsed.error }, 400);
      const ok = srv.upgrade(req, { data: {
        tool: '', id: '', identity: binding.identity, uploadIdentity: binding.uploadIdentity,
        principal: caller, artifactAuthorization: artifactAuthorization(caller), canDrive: false,
        compatibility: evaluateBrokerClientCompatibility(parsed.client), readOnlyRequested: true,
        credentialAuthenticated: true, connectionCheck: connectionCheck(caller),
      } });
      return ok ? undefined : new Response('WebSocket upgrade required', { status: 426 });
    }

    if (path === '/api/media-preview-tickets' && req.method === 'POST') {
      const ticketPrincipal = principal && wsTicketPrincipal(principal);
      if (!ticketPrincipal) return new Response('Unauthorized', { status: 401 });
      const body = await req.json().catch(() => undefined) as any;
      if (!body || typeof body.tool !== 'string' || !body.tool || body.tool.length > 1000
        || typeof body.sessionId !== 'string' || !body.sessionId || body.sessionId.length > 1000
        || (typeof body.path === 'string') === (typeof body.artifactId === 'string')
        || (body.path ?? body.artifactId).length > 4096) {
        return json({ ok: false, code: 'BAD_PARAM', error: 'One session file or artifact is required' }, 400);
      }
      let workspaceRoot: string | undefined;
      if (typeof body.path === 'string') {
        const gate = fsTrustGate();
        if (gate) return gate;
        body.sessionId = listedSessionId(body.tool, body.sessionId);
        workspaceRoot = (await discoverSession(body.tool, body.sessionId))?.cwd;
        if (!workspaceRoot) return new Response('Workspace not found', { status: 404 });
      }
      const binding: MediaPreviewBinding = {
        tool: body.tool, sessionId: body.sessionId, principal: ticketPrincipal,
        ...(typeof body.path === 'string' ? { path: body.path, workspaceRoot } : { artifactId: body.artifactId }),
      };
      const metadata = await serveMediaPreview(binding, new Request(req.url, { method: 'HEAD' }));
      if (!metadata.ok) return metadata;
      return json({ ok: true, ...mediaPreviewTickets.issue(binding),
        mimeType: metadata.headers.get('content-type'), size: Number(metadata.headers.get('content-length')) }, 201);
    }

    if (path === '/api/ws-auth-tickets' && req.method === 'POST') {
      if (!principal || !credentialAuthenticated(principal)) {
        return json({ ok: false, code: 'AUTH_REQUIRED', error: 'authenticated credential required' }, 401);
      }
      const body = await req.json().catch(() => undefined) as any;
      const connectionCheckTicket = body?.audience === 'connection-check';
      const tool = typeof body?.tool === 'string' ? body.tool.trim() : '';
      const sessionId = typeof body?.sessionId === 'string' ? listedSessionId(tool, body.sessionId.trim()) : '';
      const rawParams = body?.params;
      const allowedParams = new Set([
        'mode', 'reason', 'readOnly', 'ownerEpoch', 'ownerSeq', 'since', 'ticket',
        'initialHistory', 'artifactMode', 'clientVersion', 'contractRevision',
        'minimumBrokerRevision', 'contractSurfaceHash',
      ]);
      if ((!connectionCheckTicket && (!tool || !sessionId)) || tool.length > 1_000 || sessionId.length > 1_000
        || rawParams == null || typeof rawParams !== 'object' || Array.isArray(rawParams)) {
        return json({ ok: false, code: 'BAD_PARAM', error: 'tool, sessionId, and params are required' }, 400);
      }
      const params: Record<string, string> = {};
      for (const [key, value] of Object.entries(rawParams as Record<string, unknown>)) {
        if (!allowedParams.has(key) || typeof value !== 'string' || value.length > 4_096) {
          return json({ ok: false, code: 'BAD_PARAM', error: `invalid WebSocket ticket parameter: ${key}` }, 400);
        }
        params[key] = value;
      }
      const requestedMode = params.mode;
      if (principal.kind === 'peer'
        && (requestedMode === 'resume' || requestedMode === 'live')
        && !principal.roles.has('drive')) {
        return json({ ok: false, error: 'drive role required' }, 403);
      }
      const ticketPrincipal = wsTicketPrincipal(principal);
      if (!ticketPrincipal) {
        return json({ ok: false, error: 'broker principal required' }, 403);
      }
      return json({
        ok: true,
        ...wsAuthTickets.issue({
          targetOrigin: url.origin,
          clientOrigin: req.headers.get('origin') ?? undefined,
          audience: connectionCheckTicket ? 'connection-check' : 'session',
          tool: connectionCheckTicket ? '' : tool,
          sessionId: connectionCheckTicket ? '' : sessionId,
          params,
          identity: requestCredentialIdentity(req, url, principal),
          uploadIdentity: requestUploadIdentity(req, url, principal),
          credentialAuthenticated: true,
          principal: ticketPrincipal,
        }),
      }, 201);
    }

    const ws = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/stream$/);
    if (ws) {
      const tool = decodeURIComponent(ws[1]!);
      const id = decodeURIComponent(ws[2]!);
      const wsAuthTicket = url.searchParams.get('wsAuthTicket') ?? '';
      const ticketBinding: WsAuthTicketBinding | undefined = wsAuthTicket
        ? wsAuthTickets.consume(wsAuthTicket, tool, id, { targetOrigin: url.origin, clientOrigin: req.headers.get('origin') ?? undefined, audience: 'session' })
        : undefined;
      if (TOKEN && !ticketBinding) {
        return json({ ok: false, code: 'AUTH_REQUIRED', error: 'valid WebSocket authorization ticket required' }, 401);
      }
      const socketPrincipal = ticketBinding
        ? principalFromWsTicket(ticketBinding.principal)
        : principal;
      if (!socketPrincipal) {
        return json({ ok: false, code: 'AUTH_REQUIRED', error: 'authenticated principal required' }, 401);
      }
      if (socketPrincipal.kind === 'peer'
        && !transportPairings.isPeerGenerationActive(
          socketPrincipal.peerId,
          socketPrincipal.authGeneration,
        )) {
        return json({ ok: false, code: 'AUTH_REQUIRED', error: 'peer credential was revoked' }, 401);
      }
      const observeDenied = peerRoleDenied(socketPrincipal, 'observe');
      if (observeDenied) return observeDenied;
      const attachParams = ticketBinding
        ? new URLSearchParams(ticketBinding.params)
        : url.searchParams;
      const attachCredentialAuthenticated = ticketBinding?.credentialAuthenticated
        ?? credentialAuthenticated(socketPrincipal);
      const requestedMode = attachParams.get('mode') ?? undefined; // e.g. mode=resume → drivable attach
      if (requestedMode === 'resume' && !attachCredentialAuthenticated) {
        return json({ ok: false, code: 'RESUME_AUTH_REQUIRED', error: 'authenticated credential required for Drive resume' }, 401);
      }
      const clientContract = parseWsClientContract(attachParams);
      if (clientContract.error) {
        return json({ ok: false, code: 'BAD_PARAM', error: clientContract.error }, 400);
      }
      const requestedReason = attachParams.get('reason') ?? undefined;
      if (requestedReason !== undefined
        && !(DRIVE_ATTACH_REASONS as readonly string[]).includes(requestedReason)) {
        return json({ ok: false, code: 'BAD_PARAM', error: `unknown attach reason: ${requestedReason}` }, 400);
      }
      if (requestedReason !== undefined && requestedMode !== 'resume' && requestedMode !== 'live') {
        return json({ ok: false, code: 'BAD_PARAM', error: 'attach reason requires mode=resume or mode=live' }, 400);
      }
      // The reason/mode matrix, not merely "a reason is allowed on live".
      // `create`, `app-restore` and `lease-restore` all describe reopening a
      // Drive connection this app previously owned, which is the resume path;
      // on `live` they would name a provenance the live path cannot have.
      // `takeover` is the only intent that means "seize the running session",
      // which is what a live attach does.
      if (requestedMode === 'live' && requestedReason !== undefined && requestedReason !== 'takeover') {
        return json({ ok: false, code: 'BAD_PARAM', error: `attach reason ${requestedReason} requires mode=resume` }, 400);
      }
      // A reason-tagged LIVE takeover crosses the same explicit Drive
      // credential boundary as resume. The outer `authed` gate already covers
      // every session stream, so this is not a general remote-auth bypass —
      // but in the tokenless loopback baseline `authed` proves nothing about
      // credentials, and `credentialAuthenticated` is what proves an actual
      // shared or peer credential was supplied. Without this, takeover — the
      // one attach that seizes Drive from a live owner — would be the only
      // drive attach that never crossed the boundary.
      //
      // Reusing RESUME_AUTH_REQUIRED is deliberate. The code names the
      // boundary, not the mode, and BROKER_ERROR_CODES feeds
      // BROKER_CONTRACT_SURFACE_HASH: a new code moves the hash, and every
      // client on this same revision would then evaluate as hard-incompatible
      // and be forced read-only. Renaming a 401 is not worth that.
      if (requestedReason !== undefined && requestedMode === 'live'
        && !attachCredentialAuthenticated) {
        return json({ ok: false, code: 'RESUME_AUTH_REQUIRED', error: 'authenticated credential required for Drive takeover' }, 401);
      }
      const ownerEpoch = attachParams.get('ownerEpoch')?.trim() || undefined;
      const ownerSeqRaw = attachParams.get('ownerSeq');
      let expectedOwnerRevision: SessionOwnerRevision | undefined;
      if (requestedReason === 'join-existing') {
        const ownerSeq = ownerSeqRaw == null ? Number.NaN : Number(ownerSeqRaw);
        if (!ownerEpoch
          || ownerEpoch.length > 128
          || /[\0\r\n]/.test(ownerEpoch)
          || !Number.isSafeInteger(ownerSeq)
          || ownerSeq < 0) {
          return json({ ok: false, code: 'BAD_PARAM', error: 'join-existing requires a valid ownerEpoch and ownerSeq' }, 400);
        }
        expectedOwnerRevision = { epoch: ownerEpoch, seq: ownerSeq };
      } else if (ownerEpoch !== undefined || ownerSeqRaw !== null) {
        return json({ ok: false, code: 'BAD_PARAM', error: 'owner revision requires reason=join-existing' }, 400);
      }
      const negotiated = evaluateBrokerClientCompatibility(clientContract.client);
      // A client may DECLARE that it cannot accept mutation authority on this
      // socket. The case that forces this to exist: a client reads a session
      // whose `attachMode` its contract revision does not know, so it cannot
      // reason about what attaching means. Omitting `mode` is not the same
      // answer — a bare attach is read-only for one adapter, refused by
      // another, and full-authority for a third (opencode's shared serve, the
      // codex daemon proxy), so "attach without asking" can still land on a
      // mutable connection. Only the broker can make it uniform, so the client
      // says what it needs and the broker enforces it socket-locally.
      //
      // Folded into the socket's compatibility rather than tracked beside it,
      // because "this socket is read-only" is one fact with one set of
      // consequences — forced observe, refused mutations, no published
      // authority, no join offer — and a second flag would be a second place
      // for one of them to be forgotten. The negotiated STATUS is untouched:
      // the contract is fine, it is this attach that renounces authority. That
      // also carries the posture to the client in the hello it already reads,
      // so it stops offering Take over and a live composer.
      const roleReadOnly = socketPrincipal.kind === 'peer' && !socketPrincipal.roles.has('drive');
      const readOnlyRequested = attachParams.get('readOnly') === '1' || roleReadOnly;
      const compatibility: BrokerClientCompatibility = readOnlyRequested && !negotiated.readOnly
        ? {
          ...negotiated,
          readOnly: true,
          reason: roleReadOnly
            ? 'this paired device has observation-only access'
            : 'this client attached read-only: it cannot interpret this session\'s attach mode',
        }
        : negotiated;
      const mode = compatibility.readOnly ? 'observe' : requestedMode;
      // Carried for both drive modes. A read-only fold has already rewritten
      // `mode` to observe, which drops the reason with it — an attach that
      // renounced authority cannot be tagged with an intent to take it.
      const reason = mode === 'resume' || mode === 'live'
        ? (requestedReason as DriveAttachReason | undefined)
        : undefined;
      const artifactMode = attachParams.get('artifactMode') === 'reference' ? 'reference' : 'inline';
      const since = attachParams.get('ticket') || attachParams.get('since') || undefined;
      const historyLimit = parseInitialHistoryLimit(attachParams);
      const ok = srv.upgrade(req, {
        data: {
          tool,
          id,
          mode,
          readOnlyRequested,
          ...(requestedMode === 'observe' ? { observeRequested: true } : {}),
          ...(reason ? { reason } : {}),
          ...(expectedOwnerRevision ? { expectedOwnerRevision } : {}),
          since,
          historyLimit,
          artifactMode,
          identity: ticketBinding?.identity ?? requestCredentialIdentity(req, url, socketPrincipal),
          uploadIdentity: ticketBinding?.uploadIdentity ?? requestUploadIdentity(req, url, socketPrincipal),
          principal: socketPrincipal,
          artifactAuthorization: artifactAuthorization(socketPrincipal),
          canDrive: socketPrincipal.kind !== 'peer' || socketPrincipal.roles.has('drive'),
          compatibility,
          credentialAuthenticated: attachCredentialAuthenticated,
          ...(clientContract.clientVersion ? { clientVersion: clientContract.clientVersion } : {}),
        },
      });
      return ok ? undefined : new Response('upgrade failed', { status: 426 });
    }

    const artifact = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/artifact\/([^/]+)$/);
    if (artifact && (req.method === 'GET' || req.method === 'HEAD')) {
      if (!principal) return new Response('unauthorized', { status: 401 });
      const response = artifactStore.serve(
        decodeURIComponent(artifact[1]!),
        decodeURIComponent(artifact[2]!),
        decodeURIComponent(artifact[3]!),
        url.searchParams.get('expires'),
        url.searchParams.get('sig'),
        artifactAuthorization(principal),
        req.headers,
        req.method === 'HEAD',
        () => srv.requestIP(req) !== null,
      );
      // HEAD never opens a leased body that no consumer will drain.
      return response;
    }

    const artifactTicket = path.match(
      /^\/api\/sessions\/([^/]+)\/([^/]+)\/artifact\/([^/]+)\/ticket$/,
    );
    if (artifactTicket && req.method === 'POST') {
      if (!principal) return new Response('unauthorized', { status: 401 });
      const tool = decodeURIComponent(artifactTicket[1]!);
      const id = decodeURIComponent(artifactTicket[2]!);
      const refresh = (sessionId: string) => artifactStore.refreshDownloadTicket(
        { tool, id: sessionId },
        decodeURIComponent(artifactTicket[3]!),
        artifactAuthorization(principal),
      );
      const ticket = refresh(id) ?? refresh(listedSessionId(tool, id));
      return ticket
        ? json({ ok: true, ...ticket }, 201)
        : json({ ok: false, code: 'NOT_FOUND', error: 'artifact not found' }, 404);
    }

    if (path === '/api/transport/pairings' && req.method === 'POST') {
      try {
        const body = await req.json().catch(() => ({})) as any;
        const offer = transportPairings.createOffer({
          clientLabel: typeof body?.clientLabel === 'string' ? body.clientLabel.trim() : undefined,
          brokerUrl: body?.brokerUrl,
        });
        return json({ ok: true, ...offer }, 201);
      } catch (err) {
        if (err instanceof PairingHttpError) return json({ error: err.message, code: err.code }, err.status);
        throw err;
      }
    }

    const pairingStatus = path.match(/^\/api\/transport\/pairings\/([^/]+)$/);
    if (pairingStatus && req.method === 'GET') {
      const status = transportPairings.getOfferStatus(decodeURIComponent(pairingStatus[1]!));
      return status
        ? json({ ok: true, ...status })
        : json({ ok: false, code: 'PAIRING_NOT_FOUND', error: 'pairing offer not found' }, 404);
    }

    const acceptPairing = path.match(/^\/api\/transport\/pairings\/([^/]+)\/accept$/);
    if (acceptPairing && req.method === 'POST') {
      try {
        // Pairing IDs are canonical base64url and never need URI decoding. Validate the raw segment so
        // malformed percent escapes remain a controlled public-boundary error instead of throwing URIError.
        const pairingId = acceptPairing[1]!;
        assertPairingId(pairingId);
        const accepted = transportPairings.accept(pairingId, await readPairingAcceptanceJson(req));
        // The device checks this address as soon as it is paired, so list it before answering. The pairing
        // has committed by now and stands even when the address cannot be listed.
        const offeredBrokerUrl = transportPairings.offeredBrokerUrl(pairingId);
        if (offeredBrokerUrl) {
          try {
            serverRoutes.advertise(offeredBrokerUrl);
          } catch (error) {
            console.warn(`${LOG_PREFIX} the paired address was not advertised: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        attentionWriteBestEffort(attentionService.upsertEvent({
          dedupeKey: `device-paired:${accepted.peer.peerId}:${Date.now()}`,
          kind: 'device-paired',
          state: 'resolved',
          severity: 'informational',
          title: 'New device paired',
          summary: 'A new device was connected to this broker.',
          action: { kind: 'open-attention-inbox' },
          presentationRevision: 1,
          presentationStage: 'immediate',
        }), 'device-paired');
        return json({ ok: true, ...accepted, brokerDescriptor: BROKER_DESCRIPTOR });
      } catch (err) {
        if (err instanceof PairingHttpError) return json({ error: err.message, code: err.code }, err.status);
        throw err;
      }
    }

    if (path === '/api/transport/peers' && req.method === 'GET') {
      return json({ ok: true, peers: transportPairings.listPeers() });
    }

    const revokeTransportPeer = path.match(/^\/api\/transport\/peers\/([^/]+)$/);
    if (revokeTransportPeer && req.method === 'DELETE') {
      const peerId = decodeURIComponent(revokeTransportPeer[1]!);
      // A peer store this broker must not rewrite refuses before anything, wake registrations included.
      try {
        transportPairings.assertStoreWritable();
      } catch (err) {
        if (err instanceof PairingHttpError) return json({ error: err.message, code: err.code }, err.status);
        throw err;
      }
      // Remove durable peer-owned wake registrations before committing the
      // credential revocation. If this write fails, the peer remains active
      // and the owner receives an error that can be retried; a committed
      // revocation can therefore never leave a durable wake destination behind.
      wakePush.revokePeer(peerId);
      const revocation = transportPairings.revokeWithState(peerId);
      if (revocation) {
        wsAuthTickets.invalidatePeer(revocation.peerId);
        closePeerSockets(revocation.peerId);
        uploadStaging.revokeCredentialIdentity(revocation.credentialIdentity);
        const revokedEndpointIds = new Set([revocation.peerId, revocation.brokerPeerId]);
        for (const endpointId of revokedEndpointIds) {
          transportMailboxes.delete(endpointId);
          transportControlReplayCaches.delete(endpointId);
        }
        for (const [mailboxId, mailbox] of transportMailboxes) {
          const retained = mailbox.filter((envelope) =>
            envelope.queuedBy !== `peer:${revocation.peerId}`
            && !revokedEndpointIds.has(envelope.from ?? '')
            && !revokedEndpointIds.has(envelope.to ?? ''));
          if (retained.length) transportMailboxes.set(mailboxId, retained);
          else transportMailboxes.delete(mailboxId);
        }
        attentionWriteBestEffort(attentionService.upsertEvent({
          dedupeKey: `security-alert:revoked:${peerId}:${Date.now()}`,
          kind: 'security-alert',
          state: 'resolved',
          severity: 'action-required',
          title: 'Device access revoked',
          summary: 'A paired device was removed from this broker.',
          action: { kind: 'open-attention-inbox' },
          presentationRevision: 1,
          presentationStage: 'immediate',
        }), 'device-revoked');
      }
      return json({ ok: true, revoked: !!revocation });
    }

    if (path === '/api/transport/session-control' && req.method === 'POST') {
      let envelope: StoredTransportEnvelope;
      try {
        envelope = transportEnvelopeFromRequest(
          req,
          await readTransportRequestBytes(req),
          principal!,
        );
        if (!envelope.id || !envelope.channel || !envelope.from || !envelope.to) {
          throw new HttpStatusError(400, 'envelope id, channel, sender, and recipient are required');
        }
        if (envelope.channel !== 'session-control') throw new HttpStatusError(400, 'session-control envelopes must use channel session-control');
      } catch (err) {
        if (err instanceof HttpStatusError) return json({ error: err.message }, err.status);
        throw err;
      }
      const peer = transportPairings.brokerMaterialForRecipient(envelope.to);
      if (!peer) return json({ error: 'recipient is not an active broker transport peer' }, 403);
      if (envelope.from !== peer.peerId) return json({ error: 'sender does not match paired peer' }, 403);
      let control: ReturnType<typeof normalizeTransportControlPayload>;
      try {
        const opened = openTransportEnvelope(peer.dataKey, storedTransportEnvelopeToWire(envelope), {
          trustedSenderPublicKey: peer.identityPublicKey,
          replayCache: replayCacheForTransportPeer(peer.peerId),
        });
        control = normalizeTransportControlPayload(JSON.parse(new TextDecoder().decode(opened.bytes)));
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, statusForTransportOpenError(err));
      }
      const mc = hub.getConn(control.tool, control.sessionId);
      const events: WireEvent[] = [];
      if (mc) {
        await handleManagedClientMessage(mc, control.message, (event) => events.push(event), {
          journalScope: { identity: `transport-peer:${peer.peerId}`, tool: control.tool, sessionId: control.sessionId },
        });
        return json({ ok: true, control: { kind: control.message.kind, tool: control.tool, sessionId: control.sessionId, mode: control.mode, routed: true, events } }, 202);
      }
      return json({
        ok: true,
        control: {
          kind: control.message.kind,
          tool: control.tool,
          sessionId: control.sessionId,
          mode: control.mode,
          routed: false,
          reason: 'no attached session owner for encrypted control payload',
        },
      }, 202);
    }

    if (path === '/api/transport/envelopes' && req.method === 'POST') {
      let bytes: Uint8Array;
      let envelope: StoredTransportEnvelope;
      try {
        bytes = await readTransportRequestBytes(req);
        envelope = transportEnvelopeFromRequest(
          req,
          bytes,
          principal!,
        );
      } catch (err) {
        if (err instanceof HttpStatusError) return json({ error: err.message }, err.status);
        throw err;
      }
      if (!envelope.id || !envelope.channel || !envelope.to) return json({ error: 'envelope id, channel, and recipient are required' }, 400);
      const capacityError = transportMailboxCapacityError(envelope);
      if (capacityError) return json({ ok: false, code: 'RATE_LIMITED', error: capacityError }, 429);
      const mailbox = pruneTransportMailbox(envelope.to);
      mailbox.push(envelope);
      while (mailbox.length > TRANSPORT_MAILBOX_MAX) mailbox.shift();
      transportMailboxes.set(envelope.to, mailbox);
      return json({ ok: true, id: envelope.id, queued: mailbox.length }, 202);
    }

    if (path === '/api/transport/envelopes' && req.method === 'GET') {
      const peer = url.searchParams.get('peer')?.trim() || '';
      if (!peer) return json({ error: 'peer is required' }, 400);
      const peerToken = req.headers.get('x-cosyncing-peer-token')?.trim() || '';
      if (!peerToken) return json({ error: 'peer mailbox token is required' }, 403);
      const registered = transportPairings.verifyPeerToken(peer, peerToken);
      if (registered !== 'ok') return json({ error: 'peer mailbox token is not paired' }, 403);
      const peerTokenHash = transportMailboxTokenHash(peerToken);
      const channel = url.searchParams.get('channel')?.trim() || '';
      const mailbox = pruneTransportMailbox(peer);
      const keep: StoredTransportEnvelope[] = [];
      const out: StoredTransportEnvelope[] = [];
      for (const envelope of mailbox) {
        if (envelope.mailboxTokenHash === peerTokenHash && (!channel || envelope.channel === channel)) out.push(envelope);
        else keep.push(envelope);
      }
      if (keep.length) transportMailboxes.set(peer, keep);
      else transportMailboxes.delete(peer);
      return json({ ok: true, envelopes: out.map(transportEnvelopeJson) });
    }

    if (path === '/api/push/web-push-key' && req.method === 'GET') {
      try {
        return json({ ok: true, publicKey: webPushDelivery.vapid.publicKey() });
      } catch (err) {
        return wakePushErrorResponse(err);
      }
    }

    if (path === '/api/push/wake-tokens' && req.method === 'POST') {
      const registrationOwner = principal ? wakeRegistrationOwner(principal) : undefined;
      if (!registrationOwner) return json({ ok: false, error: 'broker principal required' }, 403);
      const body: any = await req.json().catch(() => ({}));
      try {
        const registration = wakePush.register({
          deviceId: body?.deviceId,
          platform: body?.platform,
          token: String(body?.token ?? ''),
          label: typeof body?.label === 'string' ? body.label : undefined,
          subscription: body?.subscription,
          presentation: body?.presentation,
          context: body?.context,
        }, registrationOwner);
        void attentionScheduler.tick().catch(() => {});
        return json({ ok: true, registration }, 201);
      } catch (err) {
        return wakePushErrorResponse(err);
      }
    }

    if (path === '/api/push/wake-tokens' && req.method === 'GET') {
      const registrationOwner = principal ? wakeRegistrationOwner(principal) : undefined;
      if (!registrationOwner) return json({ ok: false, error: 'broker principal required' }, 403);
      return json({ ok: true, registrations: wakePush.list(registrationOwner) });
    }

    const revokeWakeToken = path.match(/^\/api\/push\/wake-tokens\/([^/]+)$/);
    if (revokeWakeToken && req.method === 'DELETE') {
      try {
        const registrationOwner = principal ? wakeRegistrationOwner(principal) : undefined;
        if (!registrationOwner) return json({ ok: false, error: 'broker principal required' }, 403);
        const revoked = wakePush.revoke(decodeURIComponent(revokeWakeToken[1]!), registrationOwner);
        return json({ ok: true, revoked });
      } catch (err) {
        return wakePushErrorResponse(err);
      }
    }

    if (path === '/api/push/wake' && req.method === 'POST') {
      const body: any = await req.json().catch(() => ({}));
      try {
        const registration = wakePush.get(String(body?.deviceId ?? ''), { kind: 'owner' });
        const result = await dispatchWakePush(registration);
        return json(result, 202);
      } catch (err) {
        return wakePushErrorResponse(err);
      }
    }

    if (path === '/api/attention-events' && req.method === 'GET') {
      const parseInteger = (name: string, fallback: number | undefined): number | undefined => {
        const raw = url.searchParams.get(name);
        if (raw == null || raw === '') return fallback;
        const value = Number(raw);
        if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
        return value;
      };
      try {
        const clientId = url.searchParams.get('clientId') ?? '';
        const after = parseInteger('after', undefined);
        const limit = parseInteger('limit', 100);
        const waitMs = parseInteger('waitMs', 0);
        return json(await attentionService.getEvents({ clientId, after, limit, waitMs }));
      } catch (error) {
        return json({ ok: false, code: 'BAD_PARAM', error: error instanceof Error ? error.message : String(error) }, 400);
      }
    }

    if (path === '/api/attention-events/dismiss-batch' && req.method === 'POST') {
      try {
        const body = await req.json().catch(() => ({})) as Record<string, unknown>;
        return json(await attentionService.dismissBatch(body.events, body.clientId));
      } catch (error) {
        return json({
          ok: false,
          code: 'BAD_PARAM',
          error: error instanceof Error ? error.message : String(error),
        }, 400);
      }
    }

    const attentionAck = path.match(/^\/api\/attention-events\/([^/]+)\/ack$/);
    const attentionDismiss = path.match(/^\/api\/attention-events\/([^/]+)\/dismiss$/);
    const attentionMutation = attentionAck ?? attentionDismiss;
    if (attentionMutation && req.method === 'POST') {
      try {
        const eventId = decodeURIComponent(attentionMutation[1]!);
        const body = await req.json().catch(() => ({})) as any;
        const result = attentionAck
          ? await attentionService.acknowledge(eventId, body?.clientId)
          : await attentionService.dismiss(eventId, body?.clientId);
        if (!result) return json({ ok: false, code: 'NOT_FOUND', error: 'attention event not found' }, 404);
        return json({ ok: true, clientState: result });
      } catch (error) {
        return json({ ok: false, code: 'BAD_PARAM', error: error instanceof Error ? error.message : String(error) }, 400);
      }
    }

    const clearCache = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/cache$/);
    if (clearCache && req.method === 'DELETE') {
      const cleared = artifactStore.clearSession(decodeURIComponent(clearCache[1]!), decodeURIComponent(clearCache[2]!));
      return json({ ok: true, clearedArtifacts: cleared });
    }

    const fsList = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/fs$/);
    if (fsList && req.method === 'GET') {
      const trustDenied = fsTrustGate();
      if (trustDenied) return trustDenied;
      const tool = decodeURIComponent(fsList[1]!);
      const id = decodeURIComponent(fsList[2]!);
      const base = await discoverSession(tool, id);
      if (!base) return json({ ok: false, error: 'session not found', code: 'NOT_FOUND' }, 404);
      if (!base.cwd) return json({ ok: false, error: 'session has no workspace directory', code: 'NO_CWD' }, 404);
      const queryPath = url.searchParams.get('path');
      try {
        const stat = readSessionStat(base.cwd, queryPath, FILE_REACH);
        if (stat.isDirectory) {
          const directory = readSessionDirectory(base.cwd, queryPath);
          return json({ ok: true, path: directory.path, stat: directory.stat, entries: directory.entries });
        }
        return json({ ok: true, path: stat.path, stat });
      } catch (err) {
        return sessionBrowseErrorResponse(err);
      }
    }

    const fsSearch = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/fs\/search$/);
    if (fsSearch && req.method === 'GET') {
      const trustDenied = fsTrustGate();
      if (trustDenied) return trustDenied;
      const base = await discoverSession(decodeURIComponent(fsSearch[1]!), decodeURIComponent(fsSearch[2]!));
      if (!base) return json({ ok: false, error: 'session not found', code: 'NOT_FOUND' }, 404);
      if (!base.cwd) return json({ ok: false, error: 'session has no workspace directory', code: 'NO_CWD' }, 404);
      try {
        return json({ ok: true, ...await searchSessionFiles(base.cwd, url.searchParams.get('query'),
          { partial: url.searchParams.get('partial') === '1', signal: req.signal }) });
      } catch (err) {
        return sessionBrowseErrorResponse(err);
      }
    }

    const fsRead = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/fs\/read$/);
    if (fsRead && req.method === 'GET') {
      const trustDenied = fsTrustGate();
      if (trustDenied) return trustDenied;
      const tool = decodeURIComponent(fsRead[1]!);
      const id = decodeURIComponent(fsRead[2]!);
      const base = await discoverSession(tool, id);
      if (!base) return json({ ok: false, error: 'session not found', code: 'NOT_FOUND' }, 404);
      if (!base.cwd) return json({ ok: false, error: 'session has no workspace directory', code: 'NO_CWD' }, 404);
      const queryPath = url.searchParams.get('path');
      let maxBytes = FS_READ_CAP_BYTES;
      try {
        maxBytes = parseFsReadLimit(url.searchParams.get('maxBytes'));
      } catch (err) {
        return sessionBrowseErrorResponse(err);
      }
      try {
        const read = readSessionFile(base.cwd, queryPath, maxBytes, FS_READ_CAP_BYTES, FILE_REACH);
        return json({ ok: true, ...read, mimeType: mimeTypeForPath(read.path) });
      } catch (err) {
        return sessionBrowseErrorResponse(err);
      }
    }

    const fsDownload = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/fs\/download$/);
    if (fsDownload && req.method === 'GET') {
      const trustDenied = fsTrustGate();
      if (trustDenied) return trustDenied;
      const tool = decodeURIComponent(fsDownload[1]!);
      const id = decodeURIComponent(fsDownload[2]!);
      const base = await discoverSession(tool, id);
      if (!base) return json({ ok: false, error: 'session not found', code: 'NOT_FOUND' }, 404);
      if (!base.cwd) return json({ ok: false, error: 'session has no workspace directory', code: 'NO_CWD' }, 404);
      const queryPath = url.searchParams.get('path');
      let download: ReturnType<typeof prepareSessionDownload>;
      try {
        download = prepareSessionDownload(base.cwd, queryPath, FS_DOWNLOAD_MAX_BYTES, FILE_REACH);
      } catch (err) {
        return sessionBrowseErrorResponse(err);
      }
      const filename = download.path.split('/').pop() || 'download';
      const mimeType = mimeTypeForPath(download.path);
      const commonHeaders: Record<string, string> = {
        'accept-ranges': 'bytes',
        'etag': download.etag,
        'last-modified': new Date(download.mtimeMs).toUTCString(),
        'content-type': mimeType,
        'x-cosyncing-mime-type': mimeType,
        'content-disposition': attachmentContentDisposition(filename),
        'cache-control': 'private, no-store',
        'referrer-policy': 'no-referrer',
        'cross-origin-resource-policy': 'same-origin',
        'x-content-type-options': 'nosniff',
      };
      let range;
      try {
        range = ifRangeMatches(req.headers.get('if-range'), download.etag, download.mtimeMs)
          ? parseDownloadRange(req.headers.get('range'), download.size)
          : undefined;
      } catch (error) {
        closeSync(download.fd);
        if (!(error instanceof DownloadRangeError)) throw error;
        return new Response(null, {
          status: 416,
          headers: {
            ...commonHeaders,
            'content-range': `bytes */${download.size}`,
            'content-length': '0',
          },
        });
      }
      const stream = createReadStream(download.abs, {
        fd: download.fd,
        autoClose: true,
        ...(range ? { start: range.start, end: range.end } : {}),
      });
      const contentLength = range ? range.end - range.start + 1 : download.size;
      return new Response(Readable.toWeb(stream) as unknown as ReadableStream, {
        status: range ? 206 : 200,
        headers: {
          ...commonHeaders,
          'content-length': String(contentLength),
          ...(range ? { 'content-range': `bytes ${range.start}-${range.end}/${download.size}` } : {}),
        },
      });
    }

    const uploadInit = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/uploads$/);
    if (uploadInit && req.method === 'POST') {
      const tool = decodeURIComponent(uploadInit[1]!);
      const id = decodeURIComponent(uploadInit[2]!);
      const base = await discoverSession(tool, id);
      if (!base) return json({ ok: false, error: 'session not found', code: 'NOT_FOUND' }, 404);
      if (!base.cwd) return json({ ok: false, error: 'session has no workspace directory', code: 'NO_CWD' }, 404);
      let body: any = {};
      try {
        body = await req.json();
      } catch {
        /* empty body accepted only if name/mimeType provided from elsewhere */
      }
      try {
        const result = uploadStaging.init({
          tool,
          sessionId: id,
          name: String(body?.name ?? ''),
          mimeType: typeof body?.mimeType === 'string' ? body.mimeType : 'application/octet-stream',
          expectedSize: typeof body?.size === 'number' ? body.size : undefined,
          contentHash: typeof body?.contentHash === 'string' ? body.contentHash : undefined,
        }, requestUploadIdentity(req, url));
        return json({ ok: true, ...result });
      } catch (err) {
        return uploadErrorResponse(err);
      }
    }

    const uploadComplete = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/uploads\/([^/]+)\/complete$/);
    if (uploadComplete && req.method === 'POST') {
      const tool = decodeURIComponent(uploadComplete[1]!);
      const id = decodeURIComponent(uploadComplete[2]!);
      const uploadId = decodeURIComponent(uploadComplete[3]!);
      const base = await discoverSession(tool, id);
      if (!base) return json({ ok: false, error: 'session not found', code: 'NOT_FOUND' }, 404);
      if (!base.cwd) return json({ ok: false, error: 'session has no workspace directory', code: 'NO_CWD' }, 404);
      try {
        const result = await uploadStaging.complete(
          tool,
          id,
          uploadId,
          base.cwd,
          requestUploadIdentity(req, url),
        );
        return json({ ok: true, ...result });
      } catch (err) {
        return uploadErrorResponse(err);
      }
    }

    const uploadStatus = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/uploads\/([^/]+)$/);
    if (uploadStatus) {
      const tool = decodeURIComponent(uploadStatus[1]!);
      const id = decodeURIComponent(uploadStatus[2]!);
      const uploadId = decodeURIComponent(uploadStatus[3]!);
      if (req.method === 'GET') {
        try {
          const status = uploadStaging.status(
            tool,
            id,
            uploadId,
            requestUploadIdentity(req, url),
          );
          return json({ ok: true, ...status });
        } catch (err) {
          return uploadErrorResponse(err);
        }
      }
      if (req.method === 'DELETE') {
        try {
          uploadStaging.discard(
            tool,
            id,
            uploadId,
            requestUploadIdentity(req, url),
          );
          return json({ ok: true, removed: true });
        } catch (err) {
          return uploadErrorResponse(err);
        }
      }
      if (req.method === 'PATCH') {
        let offset: string | null;
        try {
          offset = parseUploadOffset(req.headers);
        } catch (err) {
          return uploadErrorResponse(err);
        }
        let chunk: Uint8Array;
        try {
          chunk = await readUploadChunkBytes(req);
        } catch (err) {
          return uploadErrorResponse(err);
        }
        try {
          const result = uploadStaging.patch(
            tool,
            id,
            uploadId,
            offset,
            chunk,
            requestUploadIdentity(req, url),
          );
          return json({ ok: true, ...result });
        } catch (err) {
          return uploadErrorResponse(err);
        }
      }
    }

    if (path === '/api/folders' && req.method === 'GET') {
      try {
        return json(await listFolders(normalizeCreateDirectory(url.searchParams.get('path')), setupStateHome()));
      } catch (error) {
        if (error instanceof InvalidCreateDirectoryError) return json({ error: error.message, code: 'BAD_PARAM' }, 400);
        return sessionBrowseErrorResponse(error);
      }
    }

    if (path === '/api/pins' && req.method === 'GET') return json(pins.snapshot);
    if (path === '/api/pins' && req.method === 'PUT') {
      const body = await req.json().catch(() => null) as { baseRevision?: number; items?: unknown } | null;
      if (!body || !Number.isSafeInteger(body.baseRevision) || body.baseRevision! < 0 || !validPins(body.items)) {
        return json({ error: 'expected baseRevision and up to 200 pins' }, 400);
      }
      if (body.baseRevision !== pins.snapshot.revision) return json(pins.snapshot, 409);
      try {
        pins.replace(body.items);
      } catch {
        return json({ error: 'pins could not be saved' }, 500);
      }
      rosterRepresentations.clear();
      rosterSafetyReconciledAt.clear();
      return json(pins.snapshot);
    }

    // Visibility is broker-authored metadata, never an adapter mutation or detach.
    const visibilityMatch = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/visibility$/);
    if (visibilityMatch && req.method === 'PATCH') {
      const tool = decodeURIComponent(visibilityMatch[1]!);
      const id = decodeURIComponent(visibilityMatch[2]!);
      if (!registry.get(tool)) return json({ error: 'unknown tool' }, 404);
      const body = await req.json().catch(() => null) as { hidden?: unknown } | null;
      if (!body || typeof body.hidden !== 'boolean') return json({ error: 'hidden must be a boolean' }, 400);
      const sessions = await discoverLocalSessions();
      const info = sessions.find((s) => s.tool === tool && s.id === id) ?? await discoverSession(tool, id);
      if (!info) return json({ error: 'session not found' }, 404);
      try {
        sessionVisibility.set(info, body.hidden);
      } catch (error) {
        if (error instanceof Error && error.message === 'HIDDEN_ANCESTOR') {
          return json({ error: 'unhide the parent session first', code: 'HIDDEN_ANCESTOR' }, 409);
        }
        return json({ error: 'visibility could not be saved' }, 500);
      }
      const affected = new Map(sessions.map((s) => [latestSessionKey(s.tool, s.id), s]));
      for (const s of latestSessionInfoByKey.values()) affected.set(latestSessionKey(s.tool, s.id), s);
      affected.set(latestSessionKey(info.tool, info.id), info);
      const updates: SessionInfo[] = [];
      const updatedKeys = new Set<string>();
      for (const previous of affected.values()) {
        const next = decorateSession(previous);
        if ((next.tool === tool && next.id === id)
          || next.appHidden !== previous.appHidden
          || next.appHiddenByAncestor !== previous.appHiddenByAncestor
          || next.appVisibilityRevision !== previous.appVisibilityRevision) {
          updates.push(next);
          updatedKeys.add(latestSessionKey(next.tool, next.id));
          rememberLatestSessionInfo(next);
          observeRosterViews(next);
        }
      }
      hub.broadcastSessionWhere((session) => updatedKeys.has(latestSessionKey(session.tool, session.id)), decorateSession);
      return json({ ok: true, session: decorateSession(info), sessions: updates });
    }

    // Generic session rename: native AgentBackend.renameSession when available, otherwise broker display alias.
    const renameSession = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/rename$/);
    if (renameSession && (req.method === 'PATCH' || req.method === 'POST')) {
      const tool = decodeURIComponent(renameSession[1]!);
      const id = decodeURIComponent(renameSession[2]!);
      const backend = registry.get(tool);
      if (!backend) return json({ error: `unknown tool: ${tool}` }, 404);
      const body: any = await req.json().catch(() => ({}));
      const title = body?.title == null ? null : Array.from(String(body.title).trim()).slice(0, 160).join('');
      let record: ReturnType<typeof sessionMetadata.renameSession> | null = null;
      let nativeSession: Awaited<ReturnType<NonNullable<typeof backend.renameSession>>> | undefined;
      if (backend.renameSession) {
        try {
          nativeSession = await backend.renameSession(id, title);
          sessionMetadata.renameSession(tool, id, null);
        } catch (error) {
          if (isNativeSessionRenameUnsupportedError(error)) {
            record = sessionMetadata.renameSession(tool, id, title);
          } else if (isSessionNotFoundError(error)) {
            // The id names nothing the adapter's store or native server publishes: a permanent
            // answer, not the transient-sounding 502 below.
            return json({ ok: false, error: 'session not found', code: 'NOT_FOUND' }, 404);
          } else {
            return json({ error: 'native session rename failed' }, 502);
          }
        }
      } else {
        record = sessionMetadata.renameSession(tool, id, title);
      }
      // A rename changes the title, not run/control state. When this session
      // is open, keep the Hub owner's fresher facts and apply only the native
      // accepted title; adapter rename responses are allowed to reconstruct
      // otherwise-idle metadata from disk.
      const liveSession = nativeSession ? hub.getConn(tool, id)?.conn.info : undefined;
      const knownTitle = acceptedSessionTitles.get(latestSessionKey(tool, id))?.title
        ?? liveSession?.title ?? latestSessionInfoByKey.get(latestSessionKey(tool, id))?.title;
      const base = nativeSession
        ? liveSession
          ? { ...liveSession, title: nativeSession.titlePending ? liveSession.title : nativeSession.title, titlePending: nativeSession.titlePending }
          : { ...nativeSession, ...(nativeSession.titlePending && knownTitle !== undefined ? { title: knownTitle } : {}) }
        : await discoverSession(tool, id);
      // The mutation reply itself is current authority, even when its base was
      // retained from a snapshot that predates an earlier rename.
      if (base) { delete (base as any)[titleObservationEpoch]; delete (base as any)[watcherObservationStartedAt]; }
      const session = base ? decorateSession(base) : undefined;
      const pendingTitle = nativeSession?.titlePending === true;
      const acceptedTitle = pendingTitle
        ? knownTitle
        : nativeSession?.title ?? session?.title ?? record?.title;
      if (pendingTitle || (acceptedTitle !== undefined && acceptedTitle !== null)) {
        const key = latestSessionKey(tool, id);
        acceptedSessionTitles.delete(key);
        acceptedSessionTitles.set(key, { epoch: ++titleMutationEpoch, acceptedAt: performance.now(), title: acceptedTitle ?? undefined, pending: pendingTitle });
        if (acceptedSessionTitles.size > 8192) acceptedSessionTitles.delete(acceptedSessionTitles.keys().next().value!);
      }
      rosterSweeps.invalidate();
      rosterRepresentations.clear();
      rosterSafetyReconciledAt.clear();
      // A NATIVE rename must also update any open connection's in-memory title: the alias was just
      // cleared, so a stale `mc.conn.info.title` would flicker back on every later status broadcast
      // until the roster poll re-corrected it (issues-part2 item 15). The alias path needs no patch —
      // decorateSession applies the alias on every broadcast.
      if (nativeSession !== undefined) {
        hub.patchSessionInfoWhere((info) => info.tool === tool && info.id === id, pendingTitle ? { titlePending: true } : { title: nativeSession.title, titlePending: undefined });
      }
      hub.broadcastSessionWhere((info) => info.tool === tool && info.id === id, decorateSession);
      return json({ ok: true, title: session?.title ?? record?.title ?? null, session });
    }

    // Generic session fork: native AgentBackend.forkSession when available; no broker-local fallback.
    const forkSession = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/fork$/);
    if (forkSession && req.method === 'POST') {
      const tool = decodeURIComponent(forkSession[1]!);
      const id = decodeURIComponent(forkSession[2]!);
      const backend = registry.get(tool);
      if (!backend) return json({ error: `unknown tool: ${tool}` }, 404);
      if (!backend.forkSession) return json({ error: 'native session fork is not available for this agent' }, 501);
      if (backend.canForkSession && !(await Promise.resolve(backend.canForkSession()).catch(() => false))) {
        return json({ error: 'native session fork is not available for this agent' }, 501);
      }
      // A session an AGENT spawned (`SessionInfo.origin === 'subagent'`) is not a user-initiated fork
      // point: its only writer is the parent run, so the fork could only be another Observe-only thread
      // the user is then dropped into. Refuse with a typed code rather than letting it become the
      // catch-all 502 below, which reads as a transient adapter failure and invites a retry.
      //
      // Deliberately TOOL-AGNOSTIC. `origin` is a protocol-level field every adapter already advertises
      // (and the roster/client already filter on), so the rule is stated once over the contract instead
      // of branching on 'codex'; any adapter that tags a session this way inherits the same refusal.
      // `exec` and `vscode` origins are NOT gated — they are automated/IDE launches with no owning
      // parent, and forking them is ordinary.
      //
      // Advertisement is not enforcement: the adapter refuses this independently (the roster row can be
      // stale, absent, or served from a peer), and this gate cannot see a source the backend cannot
      // discover. Both layers stay.
      const forkSource = await discoverSession(tool, id);
      if (isAgentOwnedSession(forkSource)) {
        // Bare string literal on purpose: check:broker-surface discovers `code:` properties by AST and
        // only reads a plain StringLiteral initializer, so a `satisfies BrokerErrorCode` here would make
        // the registered code look stale. `AGENT_OWNED_FORK_REFUSAL_CODE` is the typed anchor.
        return json({ error: AGENT_OWNED_FORK_REFUSAL, code: 'SESSION_AGENT_OWNED' }, 409);
      }
      const body: any = await req.json().catch(() => ({}));
      const messageId = typeof body?.messageId === 'string' && body.messageId.trim() ? body.messageId.trim() : null;
      let nativeSession: Awaited<ReturnType<NonNullable<typeof backend.forkSession>>> | undefined;
      try {
        nativeSession = await backend.forkSession(id, { messageId });
      } catch (err) {
        // The adapter's own agent-owned refusal is the SAME permanent answer as the gate above, and it
        // is the only one left whenever `discoverSession()` could not see the source. Classifying it as
        // the catch-all below would answer a capability boundary with a transient-sounding 502 and
        // invite a retry that can never succeed. Typed here, not sniffed from the message text.
        if (isAgentOwnedSessionError(err)) {
          // Bare string literal on purpose, as in the gate above: check:broker-surface reads `code:`
          // initializers by AST and only understands a plain StringLiteral.
          return json({ error: AGENT_OWNED_FORK_REFUSAL, code: 'SESSION_AGENT_OWNED' }, 409);
        }
        // An id the adapter's store or native server does not publish is a permanent answer too.
        if (isSessionNotFoundError(err)) return json({ ok: false, error: 'session not found', code: 'NOT_FOUND' }, 404);
        // So is a session the configured runtime must not continue (omp: a newer omp wrote it).
        if (isNativeSessionUnresumableError(err)) return json({ error: err.message }, 409);
        return json({ error: 'native session fork failed' }, 502);
      }
      const base = nativeSession || await discoverSession(tool, id);
      const session = base ? decorateSession(base) : undefined;
      return json({ ok: true, session });
    }

    // Generic session clone: native AgentBackend.cloneSession when available; kept separate from
    // fork so clone/head-copy semantics are never silently overloaded onto fork-point behavior.
    const cloneSession = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/clone$/);
    if (cloneSession && req.method === 'POST') {
      const tool = decodeURIComponent(cloneSession[1]!);
      const id = decodeURIComponent(cloneSession[2]!);
      const backend = registry.get(tool);
      if (!backend) return json({ error: `unknown tool: ${tool}` }, 404);
      if (!backend.cloneSession) return json({ error: 'native session clone is not available for this agent' }, 501);
      let nativeSession: Awaited<ReturnType<NonNullable<typeof backend.cloneSession>>> | undefined;
      try {
        nativeSession = await backend.cloneSession(id);
      } catch (err) {
        if (isSessionNotFoundError(err)) return json({ ok: false, error: 'session not found', code: 'NOT_FOUND' }, 404);
        return json({ error: 'native session clone failed' }, 502);
      }
      const base = nativeSession || await discoverSession(tool, id);
      const session = base ? decorateSession(base) : undefined;
      return json({ ok: true, session });
    }

    // ── Gated R2 transcript export (Slice 6) ─────────────────────────────────────
    // Two-step, generic over the adapter (never a tool-name branch): preflight issues a confirmation
    // nonce bound to action/session/revision/format/redaction-mode/tier (rules 3-5); execute consumes
    // it, rate-limits, and runs the redact+attachment pipeline. Availability = adapter hook presence
    // AND the reviewed R2 registry; T2 (non-loopback) is default-deny unless locally enabled.
    const exportPreflight = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/export\/preflight$/);
    if (exportPreflight && req.method === 'POST') {
      const tool = decodeURIComponent(exportPreflight[1]!);
      const id = decodeURIComponent(exportPreflight[2]!);
      const backend = registry.get(tool);
      if (!backend) return json({ error: `unknown tool: ${tool}` }, 404);
      const action = getR2Action('transcriptExport');
      if (!action || typeof backend.exportTranscript !== 'function' || !backend.transcriptExportFormat) {
        return json({ error: 'transcript export is not available for this agent' }, 501);
      }
      const tier = 'T2' as const;
      const avail = r2ActionAvailable(action, tier, HTTP_R2_ENABLED_ACTIONS);
      if (!avail.allowed) return json({ error: avail.reason, code: 'R2_DISABLED' }, 403);
      const base = await discoverSession(tool, id);
      if (!base) return json({ error: 'session not found' }, 404);
      const revision = deriveSessionRevision(base, action.revisionBinding);
      const format = backend.transcriptExportFormat;
      const redactionMode = 'redacted-full';
      const { nonce, expiresAt } = issueConfirmNonce({ actionId: action.id, tool, sessionId: id, revision, format, redactionMode, tier }, R2_NONCE_TTL_TEST_MS || action.nonceTtlMs);
      const retentionMinutes = Math.round(action.retentionMs / 60000);
      return json({
        ok: true,
        nonce,
        expiresAt,
        confirm: {
          action: action.id,
          tool,
          sessionId: id,
          sessionTitle: base.title,
          format,
          redactionMode,
          tier,
          retentionMinutes,
          sizeCapBytes: r2MaxBytes(action),
          irreversible: false,
          message:
            `Download the FULL transcript of “${base.title}” as a redacted ${format.toUpperCase()} file. It contains prompts, model responses, code, tool output, and file paths; ` +
            `high-confidence secrets are redacted but not guaranteed removed. It is stored on the broker for ${retentionMinutes} minutes and anyone with the downloaded file can read it.`,
        },
      });
    }

    const exportExecute = path.match(/^\/api\/sessions\/([^/]+)\/([^/]+)\/export$/);
    if (exportExecute && req.method === 'POST') {
      const tool = decodeURIComponent(exportExecute[1]!);
      const id = decodeURIComponent(exportExecute[2]!);
      const backend = registry.get(tool);
      if (!backend) return json({ error: `unknown tool: ${tool}` }, 404);
      const action = getR2Action('transcriptExport');
      if (!action || typeof backend.exportTranscript !== 'function' || !backend.transcriptExportFormat) {
        return json({ error: 'transcript export is not available for this agent' }, 501);
      }
      const tier = 'T2' as const;
      const avail = r2ActionAvailable(action, tier, HTTP_R2_ENABLED_ACTIONS);
      if (!avail.allowed) return json({ error: avail.reason, code: 'R2_DISABLED' }, 403);
      const body: any = await req.json().catch(() => ({}));
      // Reject any client-supplied path key or unexpected parameter (rule 6): the adapter owns the
      // native destination; the client may pass only the confirmation nonce.
      for (const key of Object.keys(body ?? {})) {
        if (action.paramSchema.rejectKeys.includes(key)) return json({ error: `parameter '${key}' is not allowed for transcript export`, code: 'BAD_PARAM' }, 400);
        if (!action.paramSchema.allowedKeys.includes(key)) return json({ error: `unexpected parameter '${key}'`, code: 'BAD_PARAM' }, 400);
      }
      const base = await discoverSession(tool, id);
      if (!base) return json({ error: 'session not found' }, 404);
      const revision = deriveSessionRevision(base, action.revisionBinding);
      const verdict = consumeConfirmNonce(String(body?.nonce ?? ''), {
        actionId: action.id,
        tool,
        sessionId: id,
        revision,
        format: backend.transcriptExportFormat,
        redactionMode: 'redacted-full',
        tier,
      });
      if (!verdict.ok) return json({ error: verdict.reason, code: 'CONFIRMATION_STALE' }, 409);
      const slot = reserveR2RateSlot(action, tool, id);
      if (!slot.ok) return json({ error: slot.reason, code: 'RATE_LIMITED' }, 429);
      const result = await runTranscriptExport({
        backend,
        action,
        session: { tool, id, cwd: base.cwd, title: base.title },
        artifactStore,
        workRoot: TRANSCRIPT_EXPORT_WORK_ROOT,
      });
      if (!result.ok || !result.artifact) {
        return json({ error: result.error, code: result.code }, result.status);
      }
      if (!principal) return new Response('unauthorized', { status: 401 });
      const authorizedArtifact = artifactStore.authorizeReference(
        { tool, id },
        result.artifact,
        artifactAuthorization(principal),
      );
      return json({ ok: true, artifact: authorizedArtifact });
    }

    // Display-only project rename: PATCH /api/projects/rename  (body: {cwd, name})
    // This aliases the roster project group only; it never renames or moves the real directory.
    if (path === '/api/projects/rename' && (req.method === 'PATCH' || req.method === 'POST')) {
      const body: any = await req.json().catch(() => ({}));
      const cwd = typeof body?.cwd === 'string' ? body.cwd.trim() : '';
      if (!cwd || cwd.includes('\0')) return json({ error: 'cwd is required' }, 400);
      const name = body?.name == null ? null : String(body.name);
      const record = sessionMetadata.renameProject(cwd, name);
      hub.broadcastSessionWhere((info) => info.cwd === cwd, decorateSession);
      return json({ ok: true, cwd, projectName: record?.name ?? null });
    }

    // Create a brand-new session: POST /api/sessions/:tool  (body: {directory?, title?})
    const create = path.match(/^\/api\/sessions\/([^/]+)$/);
    if (create && req.method === 'POST') {
      const tool = decodeURIComponent(create[1]!);
      const backend = registry.get(tool);
      if (!backend?.createSession) return json({ error: `tool '${tool}' cannot create sessions` }, 400);
      let body: any = {};
      try {
        body = await req.json();
      } catch {
        /* empty body ok */
      }
      try {
        const options = normalizeCreateSessionOptions(body ?? {});
        await prepareBackendSessionCreation(backend);
        await requireSupportedModelSelection(backend, options.model);
        await requireSupportedCreationMode(backend, options.permissionMode);
        const info = await backend.createSession(options);
        safeRecordMetadata('create', () => {
          sessionMetadata.recordAppCreatedSession(info);
          if (!backend.renameSession && options.title?.trim()) {
            sessionMetadata.renameSession(tool, info.id, options.title);
          }
          return true;
        });
        return json({ session: decorateSession(info), attachMode: createdSessionAttachMode(info) });
      } catch (err) {
        if (err instanceof Error && err.name === 'ModelSelectionUnsupportedError') {
          return json(
            { error: err.message, code: 'MODEL_SELECTION_UNSUPPORTED' },
            409,
          );
        }
        if (err instanceof Error && err.name === 'PermissionModeUnsupportedError') {
          return json({ error: err.message, code: 'PERMISSION_MODE_UNSUPPORTED' }, 409);
        }
        if (err instanceof ModelCatalogUnavailableError) {
          return json(
            { error: 'model catalog refresh failed', code: 'MODEL_CATALOG_UNAVAILABLE' },
            503,
          );
        }
        if (err instanceof ModeCatalogUnavailableError) {
          return json(
            { error: 'mode catalog refresh failed', code: 'MODE_CATALOG_UNAVAILABLE' },
            503,
          );
        }
        if (err instanceof InvalidCreateDirectoryError) return json({ error: err.message }, 400);
        if (isSessionCreateTemporarilyUnavailableError(err)) {
          return json({
            error: err.message,
            code: 'SESSION_CREATE_TEMPORARILY_UNAVAILABLE',
            detailCode: err.detailCode,
            retryable: true,
          }, 503);
        }
        return json({ error: String(err) }, 500);
      }
    }

    // ── Scheduled sends: list / create / edit / lifecycle actions / cancel ──
    if (path === '/api/schedules' && req.method === 'GET') {
      return json({ ok: true, schedules: scheduleStore.list() });
    }
    if (path === '/api/schedules' && req.method === 'POST') {
      const body: any = await req.json().catch(() => ({}));
      const kind = body?.kind === 'new-session' ? 'new-session' as const : body?.kind === 'message' ? 'message' as const : undefined;
      if (!kind) return scheduleInvalid("kind must be 'message' or 'new-session'");
      const tool = typeof body?.tool === 'string' ? body.tool.trim() : '';
      if (!tool || !registry.get(tool)) return scheduleInvalid(`unknown tool '${tool}'`);
      const text = typeof body?.text === 'string' ? body.text.trim() : '';
      if (!text) return scheduleInvalid('text is required');
      if (text.length > 32_000) return scheduleInvalid('text is too long (max 32000 chars)');
      let cron: ScheduleCron | undefined;
      let retryPolicy: ScheduleRetryPolicy | undefined;
      try {
        if (body?.cron != null) {
          if (!body.cron || typeof body.cron !== 'object' || Array.isArray(body.cron)) {
            return scheduleInvalid('cron must be an object', 'SCHEDULE_CRON_INVALID');
          }
          cron = validateScheduleCron(body.cron as ScheduleCron);
        }
        if (body?.retryPolicy != null) {
          if (!body.retryPolicy || typeof body.retryPolicy !== 'object' || Array.isArray(body.retryPolicy)) {
            return scheduleInvalid('retryPolicy must be an object');
          }
          retryPolicy = validateRetryPolicy(body.retryPolicy as ScheduleRetryPolicy);
        }
      } catch (error) {
        return scheduleErrorResponse(error);
      }
      if (cron && body?.at != null) return scheduleInvalid('at is broker-computed and must be omitted when cron is supplied');
      const at = cron ? undefined : Number(body?.at);
      if (!cron && (!Number.isFinite(at) || (at ?? 0) <= 0)) return scheduleInvalid('at must be an epoch-ms timestamp');
      if (at !== undefined && at < attentionClock.now() - 60_000) return scheduleInvalid('at is in the past');
      if (body?.repeat != null && body.repeat !== '' && body.repeat !== 'daily' && body.repeat !== 'weekdays') {
        return scheduleInvalid("repeat must be 'daily' or 'weekdays'");
      }
      const repeat = body?.repeat === 'daily' || body?.repeat === 'weekdays' ? body.repeat as ScheduleRepeat : undefined;
      if (cron && repeat) return scheduleInvalid('repeat and cron are mutually exclusive');
      if (kind === 'message' && repeat) return scheduleInvalid('legacy repeat is only valid for new-session schedules');
      if (kind === 'message' && cron) return scheduleInvalid('message schedules are one-shot; cron is only valid for new-session schedules');
      const timeZone = typeof body?.timeZone === 'string' && body.timeZone.trim() ? body.timeZone.trim() : undefined;
      if (timeZone && !isValidTimeZone(timeZone)) return scheduleInvalid('timeZone must be a valid IANA time-zone name');
      if (timeZone && (kind !== 'new-session' || !repeat)) return scheduleInvalid('timeZone is only valid for legacy repeating new-session schedules');
      if (scheduleStore.scheduledCount() >= MAX_SCHEDULED) return json({ ok: false, error: `too many live schedules (max ${MAX_SCHEDULED})`, code: 'SCHEDULE_INVALID' }, 429);
      let created: ScheduleRecord;
      try {
        if (kind === 'message') {
          const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
          if (!sessionId) return scheduleInvalid('sessionId is required for a message schedule');
          const sessionTitle = typeof body?.sessionTitle === 'string' && body.sessionTitle.trim()
            ? Array.from(body.sessionTitle.trim()).slice(0, 160).join('')
            : undefined;
          created = scheduleStore.create({ kind, tool, sessionId, sessionTitle, text, at: at!, retryPolicy });
        } else {
          if (!registry.get(tool)?.createSession) return scheduleInvalid(`tool '${tool}' cannot create sessions`);
          const directory = typeof body?.directory === 'string' && body.directory.trim() ? body.directory.trim() : undefined;
          const title = typeof body?.title === 'string' && body.title.trim() ? Array.from(body.title.trim()).slice(0, 160).join('') : undefined;
          let model: ModelSelection | undefined;
          try {
            model = normalizeModelSelection(body?.model);
            await requireSupportedModelSelection(registry.get(tool)!, model);
          } catch (error) {
            const catalogUnavailable =
              error instanceof ModelCatalogUnavailableError;
            return json(
              {
                ok: false,
                code: catalogUnavailable
                  ? 'MODEL_CATALOG_UNAVAILABLE'
                  : 'MODEL_SELECTION_UNSUPPORTED',
                error:
                  catalogUnavailable
                    ? 'model catalog refresh failed'
                    : error instanceof Error
                    ? error.message
                    : 'selected model is unavailable',
              },
              catalogUnavailable ? 503 : 409,
            );
          }
          created = cron
            ? scheduleStore.create({ kind, tool, directory, title, text, cron, retryPolicy, ...(model ? { model } : {}) })
            : scheduleStore.create({ kind, tool, directory, title, text, at: at!, repeat, retryPolicy, timeZone, ...(model ? { model } : {}) });
        }
      } catch (error) {
        return scheduleErrorResponse(error);
      }
      void scheduleRunner.tick().catch(() => {});
      return json({ ok: true, schedule: created }, 201);
    }

    const scheduleActionRoute = path.match(/^\/api\/schedules\/([^/]+)\/actions$/);
    if (scheduleActionRoute && req.method === 'POST') {
      const id = decodeURIComponent(scheduleActionRoute[1]!);
      if (scheduleRunner.isInFlight(id)) {
        return scheduleErrorResponse(new ScheduleMutationError('SCHEDULE_INVALID_STATE', 'schedule delivery is in flight'));
      }
      const body: any = await req.json().catch(() => ({}));
      const action = body?.action as ScheduleAction;
      if (action !== 'pause' && action !== 'resume' && action !== 'run-now' && action !== 'recover-quota') {
        return scheduleInvalid("action must be 'pause', 'resume', 'run-now', or 'recover-quota'");
      }
      const expectedRevision = Number(body?.expectedRevision);
      if (!Number.isInteger(expectedRevision) || expectedRevision < 1) return scheduleInvalid('expectedRevision must be a positive integer');
      try {
        const schedule = action === 'pause'
          ? scheduleStore.pause(id, expectedRevision)
          : action === 'resume'
            ? scheduleStore.resume(id, expectedRevision)
            : action === 'run-now'
              ? scheduleStore.runNow(id, expectedRevision)
              : scheduleStore.recoverQuota(id, expectedRevision);
        void scheduleRunner.tick().catch(() => {});
        return json({ ok: true, schedule });
      } catch (error) {
        return scheduleErrorResponse(error, scheduleStore.get(id));
      }
    }

    const scheduleRoute = path.match(/^\/api\/schedules\/([^/]+)$/);
    if (scheduleRoute && req.method === 'PATCH') {
      const id = decodeURIComponent(scheduleRoute[1]!);
      if (scheduleRunner.isInFlight(id)) {
        return scheduleErrorResponse(new ScheduleMutationError('SCHEDULE_INVALID_STATE', 'schedule delivery is in flight'));
      }
      const body: any = await req.json().catch(() => ({}));
      if (body?.kind !== undefined || body?.tool !== undefined || body?.sessionId !== undefined) {
        return scheduleInvalid('kind, tool, and sessionId are immutable');
      }
      const expectedRevision = Number(body?.expectedRevision);
      if (!Number.isInteger(expectedRevision) || expectedRevision < 1) return scheduleInvalid('expectedRevision must be a positive integer');
      if (body?.at !== undefined) {
        const at = Number(body.at);
        if (!Number.isFinite(at) || at <= 0) return scheduleInvalid('at must be an epoch-ms timestamp');
        if (at < attentionClock.now() - 60_000) return scheduleInvalid('at is in the past');
      }
      const update: ScheduleUpdate = { expectedRevision };
      for (const field of ['text', 'at', 'repeat', 'cron', 'retryPolicy', 'timeZone', 'sessionTitle', 'directory', 'title'] as const) {
        if (Object.prototype.hasOwnProperty.call(body, field)) (update as any)[field] = body[field];
      }
      try {
        const schedule = scheduleStore.update(id, update);
        void scheduleRunner.tick().catch(() => {});
        return json({ ok: true, schedule });
      } catch (error) {
        return scheduleErrorResponse(error, scheduleStore.get(id));
      }
    }
    if (scheduleRoute && req.method === 'DELETE') {
      const id = decodeURIComponent(scheduleRoute[1]!);
      if (scheduleRunner.isInFlight(id)) {
        return scheduleErrorResponse(new ScheduleMutationError('SCHEDULE_INVALID_STATE', 'schedule delivery is in flight'));
      }
      const existing = scheduleStore.get(id);
      if (!existing) return json({ ok: false, error: 'unknown schedule', code: 'SCHEDULE_NOT_FOUND' }, 404);
      try {
        if (existing.state === 'scheduled' || existing.state === 'paused') return json({ ok: true, schedule: scheduleStore.cancel(id) });
        return json({ ok: true, removed: scheduleStore.remove(id) });
      } catch (error) {
        return scheduleErrorResponse(error, scheduleStore.get(id));
      }
    }

    // The agent's send_file tool POSTs here to deliver a file from its workspace to the app.
    // {sessionID, path|rawPath, tool?} → surface it to that session's clients as a file-artifact.
    if (path === '/api/tool/send_file' && req.method === 'POST') {
      let body: any = {};
      try {
        body = await req.json();
      } catch {
        /* empty body */
      }
      const sid = String(body?.sessionID ?? '');
      const toolName = String(body?.tool ?? 'opencode');
      const fp = String(body?.path ?? body?.rawPath ?? '');
      if (!sid || !fp) return new Response('missing sessionID or path', { status: 400 });
      const mc = hub.getConn(toolName, sid);
      if (!mc)
        return new Response('this session is not open in the app right now — open it on your phone, then retry', { status: 404 });
      const r = await mc.surfaceExplicit(fp);
      return new Response(r.detail, { status: r.ok ? 200 : 400, headers: { 'content-type': 'text/plain' } });
    }

    // ── Pi live bridge (Mode A): the in-session extension relays here ──
    // hello: a live Pi session announced itself → adopt a bridged connection into the Hub (pinned),
    // so a phone attach reuses it instead of spawning a second `pi --mode rpc` on the same JSONL.
    if (path === '/pi/bridge/hello' && req.method === 'POST') {
      const b: any = decodedBridgeBody ?? await req.json().catch(() => ({}));
      if (b?.epoch !== undefined && (typeof b.epoch !== 'string' || !/^[A-Za-z0-9-]{1,80}$/.test(b.epoch))) return json({ error: 'invalid bridge generation' }, 400);
      if (piBridge.isClosed(b?.epoch)) return json({ error: 'closed bridge generation' }, 410);
      const sessionFile = String(b?.sessionFile ?? '');
      if (!sessionFile) return new Response('missing sessionFile', { status: 400 });
      const id = bridgeId(sessionFile);
      const incomingEpoch = typeof b?.epoch === 'string' ? b.epoch : undefined;
      if (!piBridge.canHello(id, incomingEpoch)) return json({ error: 'session already bridged by another terminal; close it or reload after it exits' }, 409);
      piBridgeIds.remember(id, sessionFile);
      const bridgeThinkingLevel = normalizePiBridgeThinkingLevel(b?.thinkingLevel);
      // A provider is REQUIRED for a currentModel to exist at all
      // (`validSessionCurrentModel` rejects an empty `providerID`), and the
      // shipped bridge extension sends `String(model.provider ?? '')` precisely
      // because a native model can have an id and no provider. Emitting `''`
      // there made the whole hello fail its decode, and a failed hello is not a
      // missing model — it is a session that never attaches at all.
      // So: claim a model only when the claim is expressible.
      const bridgeProviderID = String(b?.model?.providerID ?? '').trim();
      const bridgeCurrentModel = b?.model?.modelID && bridgeProviderID.length > 0
        ? {
            providerID: bridgeProviderID,
            modelID: String(b.model.modelID),
            ...(bridgeThinkingLevel ? { reasoningEffort: bridgeThinkingLevel } : {}),
          }
        : undefined;
      const bridgeNativeId = typeof b?.nativeId === 'string' && b.nativeId.trim().length <= 512
        ? b.nativeId.trim()
        : '';
      const info: SessionInfo = {
        id, tool: 'pi', machine: MACHINE,
        ...(bridgeNativeId ? { nativeId: bridgeNativeId } : {}),
        title: piBridge.get(id)?.info.title ?? '',
        titlePending: true,
        cwd: b?.cwd ? String(b.cwd) : undefined,
        // A bridge hello is exact live-source activity. Publish that observation
        // time so the default recent-session roster does not hide an otherwise
        // undated terminal session; it is never used as artifact ownership.
        updatedAt: Date.now(),
        status: b?.running === true ? 'working' : 'idle',
        attachMode: 'live',
        model: b?.model?.label || b?.model?.name || b?.model?.modelID ? String(b.model.label ?? b.model.name ?? b.model.modelID) : undefined,
        currentModel: bridgeCurrentModel,
        control: {
          drive: {
            supported: false,
            state: 'unavailable',
            reason: 'This Pi session is already synced with the terminal through the bridge; no Drive takeover is needed.',
          },
          terminalSync: {
            supported: true,
            syncAvailable: true,
            active: true,
            presence: 'shared',
            label: 'Synced with Pi terminal',
            note: `This Pi session is connected through the ${PRODUCT_IDENTITY.productName} bridge extension.`,
          },
        },
      };
      const conn = piBridge.hello(id, info, typeof b?.epoch === 'string' ? b.epoch : undefined);
      if (b?.prepare !== true) conn.ingestHistory(b?.history); // backfill the conversation-so-far (idempotent on re-hello)
      conn.setCommands(b?.commands); // the user's skills/templates → richer palette than /stop
      conn.setModelOptions(b?.models, bridgeCurrentModel?.reasoningEffort);
      const adopted = hub.adopt('pi', id, conn); // pinned: lives as long as the terminal session, not the clients
      if (typeof b?.running === 'boolean') conn.ingest({ t: 'status', running: b.running });
      if (b?.running === true && b?.activeRun?.status === 'running') conn.publishActiveRun(b.activeRun);
      // Complete hello without yielding; title enrichment has its own owner fence.
      void refreshRegisteredTitle('pi', id, conn);
      // Journal the row now: the extension sends no frame until the user acts, so a delta or ETag
      // poller would otherwise learn of this live session only at its first frame.
      rosterPublication.publishOwnerFrame(adopted.conn.info);
      return json({ ok: true, id });
    }
    // events: the extension pushes a batch of session events → fan out to attached clients.
    if (path === '/pi/bridge/events' && req.method === 'POST') {
      const b: any = decodedBridgeBody ?? await req.json().catch(() => ({}));
      const conn = piBridge.get(piBridgeIds.canonicalize(String(b?.id ?? '')));
      if (!conn) return new Response('unknown bridge', { status: 404 });
      if (piBridge.isClosed(b?.epoch) || !conn.matchesEpoch(b?.epoch)) return new Response('closed bridge generation', { status: 410 });
      for (const ev of Array.isArray(b?.events) ? b.events : []) conn.ingest(ev);
      return json({ ok: true });
    }
    // Scoped replacement for the legacy general-control `/api/tool/send_file` call. The bridge id
    // selects a live Pi session and `surfaceExplicit` independently jails the path to its workspace.
    if (path === '/pi/bridge/send-file' && req.method === 'POST') {
      const b: any = await req.json().catch(() => ({}));
      const id = piBridgeIds.canonicalize(String(b?.id ?? ''));
      const conn = piBridge.get(id);
      if (!conn) return json({ ok: false, code: 'NOT_FOUND', error: 'unknown bridge' }, 404);
      const mc = hub.getConn('pi', id);
      if (!mc) return json({ ok: false, code: 'NOT_FOUND', error: 'bridge session is not open' }, 404);
      const result = await mc.surfaceExplicit(String(b?.path ?? ''));
      return json({ ok: result.ok, detail: result.detail }, result.ok ? 200 : 400);
    }
    // commands: the extension long-polls for actions to perform (inject prompt, abort, …).
    if (path === '/pi/bridge/commands' && req.method === 'GET') {
      const conn = piBridge.get(piBridgeIds.canonicalize(url.searchParams.get('id') ?? ''));
      if (!conn) return new Response('unknown bridge', { status: 404 });
      if (piBridge.isClosed(url.searchParams.get('epoch')) || !conn.matchesEpoch(url.searchParams.get('epoch') ?? undefined)) return new Response('closed bridge generation', { status: 410 });
      const commands = await conn.takeCommands(req.signal);
      return json({ commands });
    }
    // status: is a session currently live-bridged? (used to gate attach + mark the roster live)
    if (path === '/pi/bridge/status' && req.method === 'GET') {
      return json({ bridged: piBridge.has(piBridgeIds.canonicalize(url.searchParams.get('id') ?? '')) });
    }
    // bye: the session shut down → let the registry decide. A `reload` (or unknown reason) is held
    // open briefly so the same-id re-hello reclaims the live connection (the phone stays attached);
    // quit/new/resume/fork tear down now and notify the phone. See PiBridgeRegistry.bye.
    if (path === '/pi/bridge/bye' && req.method === 'POST') {
      const b: any = await req.json().catch(() => ({}));
      const id = piBridgeIds.canonicalize(String(b?.id || (b?.sessionFile ? bridgeId(String(b.sessionFile)) : '')));
      const closing = piBridge.get(id);
      if (closing?.matchesEpoch(b?.epoch)) for (const event of Array.isArray(b?.finalEvents) ? b.finalEvents : []) {
        if (event?.t === 'run-summary' || event?.t === 'status') closing.ingest(event);
      }
      piBridge.closeEpoch(b?.epoch);
      if (typeof b?.epoch === 'string') piBridgePayloads.cancelEpoch(b.epoch);
      const reason = b?.reason ? String(b.reason) : undefined;
      if (id && closing?.matchesEpoch(b?.epoch)) piBridge.bye(id, reason);
      return json({ ok: true });
    }

    // ── omp live bridge (Mode A): the in-session omp extension relays here ──
    // Same contract as the Pi family above, keyed by tool 'omp' with omp terminal-sync labels and
    // the omp bridge registry (OMP_DIALECT connections, omp:run: keys, omp-bridge sources).
    // Every route needs a ready omp runtime. A hello answers its own native attestation first: that
    // omp process can never register with an unverified version, so its bridge stops on that code,
    // while a runtime refusal (the broker's configured omp) can clear without restarting the terminal.
    const ompHello = path === '/omp/bridge/hello' && req.method === 'POST';
    if (path.startsWith('/omp/bridge/') && !ompHello) {
      const readiness = await currentOmpRuntimeReadiness();
      if (!readiness.ready) {
        return json({ ok: false, code: readiness.detailCode, error: readiness.message }, 409);
      }
    }
    if (ompHello) {
      const b: any = decodedBridgeBody ?? await req.json().catch(() => ({}));
      if (b?.epoch !== undefined && (typeof b.epoch !== 'string' || !/^[A-Za-z0-9-]{1,80}$/.test(b.epoch))) return json({ error: 'invalid bridge generation' }, 400);
      if (ompBridge.isClosed(b?.epoch)) return json({ error: 'closed bridge generation' }, 410);
      if (!isOmpVerifiedVersion(b?.nativeVersion)) {
        return json({
          ok: false,
          code: 'OMP_BRIDGE_NATIVE_VERSION_UNVERIFIED',
          error: `OMP bridge registration requires a verified native version (${ompVerifiedVersionsText()}).`,
        }, 409);
      }
      const readiness = await currentOmpRuntimeReadiness();
      if (!readiness.ready) {
        return json({ ok: false, code: readiness.detailCode, error: readiness.message }, 409);
      }
      const sessionFile = String(b?.sessionFile ?? '');
      if (!sessionFile) return new Response('missing sessionFile', { status: 400 });
      if (ompPathCollision) {
        return json({
          ok: false,
          code: ompPathCollision.code,
          error: ompPathCollision.summary,
          remediation: ompPathCollision.remediation,
        }, 409);
      }
      const id = bridgeId(sessionFile);
      const incomingEpoch = typeof b?.epoch === 'string' ? b.epoch : undefined;
      if (!ompBridge.canHello(id, incomingEpoch)) return json({ error: 'session already bridged by another terminal; close it or reload after it exits' }, 409);
      ompBridgeIds.remember(id, sessionFile);
      const bridgeThinkingLevel = normalizePiBridgeThinkingLevel(b?.thinkingLevel);
      // A provider is REQUIRED for a currentModel to exist at all
      // (`validSessionCurrentModel` rejects an empty `providerID`), and the
      // shipped bridge extension sends `String(model.provider ?? '')` precisely
      // because a native model can have an id and no provider. Emitting `''`
      // there made the whole hello fail its decode, and a failed hello is not a
      // missing model — it is a session that never attaches at all.
      // So: claim a model only when the claim is expressible.
      const bridgeProviderID = String(b?.model?.providerID ?? '').trim();
      const bridgeCurrentModel = b?.model?.modelID && bridgeProviderID.length > 0
        ? {
            providerID: bridgeProviderID,
            modelID: String(b.model.modelID),
            ...(bridgeThinkingLevel ? { reasoningEffort: bridgeThinkingLevel } : {}),
          }
        : undefined;
      const bridgeNativeId = typeof b?.nativeId === 'string' && b.nativeId.trim().length <= 512
        ? b.nativeId.trim()
        : '';
      const info: SessionInfo = {
        id, tool: 'omp', machine: MACHINE,
        ...(bridgeNativeId ? { nativeId: bridgeNativeId } : {}),
        title: ompBridge.get(id)?.info.title ?? '',
        titlePending: true,
        cwd: b?.cwd ? String(b.cwd) : undefined,
        // Same rule as pi: a bridge hello is exact live-source activity, published so the default
        // recent-session roster does not hide an undated terminal session; never artifact ownership.
        updatedAt: Date.now(),
        status: b?.running === true ? 'working' : 'idle',
        attachMode: 'live',
        model: b?.model?.label || b?.model?.name || b?.model?.modelID ? String(b.model.label ?? b.model.name ?? b.model.modelID) : undefined,
        currentModel: bridgeCurrentModel,
        control: {
          drive: {
            supported: false,
            state: 'unavailable',
            reason: 'This omp session is already synced with the terminal through the bridge; no Drive takeover is needed.',
          },
          terminalSync: {
            supported: true,
            syncAvailable: true,
            active: true,
            presence: 'shared',
            label: 'Synced with omp terminal',
            note: `This omp session is connected through the ${PRODUCT_IDENTITY.productName} bridge extension.`,
          },
        },
      };
      const conn = ompBridge.hello(id, info, typeof b?.epoch === 'string' ? b.epoch : undefined);
      if (b?.prepare !== true) conn.ingestHistory(b?.history); // backfill the conversation-so-far (idempotent on re-hello)
      conn.setCommands(b?.commands); // the user's skills/templates → richer palette than /stop
      conn.setModelOptions(b?.models, bridgeCurrentModel?.reasoningEffort);
      const adopted = hub.adopt('omp', id, conn); // pinned: lives as long as the terminal session, not the clients
      if (typeof b?.running === 'boolean') conn.ingest({ t: 'status', running: b.running });
      if (b?.running === true && b?.activeRun?.status === 'running') conn.publishActiveRun(b.activeRun);
      // Complete hello without yielding; title enrichment has its own owner fence.
      void refreshRegisteredTitle('omp', id, conn);
      // Journal the row now: the extension sends no frame until the user acts, so a delta or ETag
      // poller would otherwise learn of this live session only at its first frame.
      rosterPublication.publishOwnerFrame(adopted.conn.info);
      return json({ ok: true, id });
    }
    // events: the extension pushes a batch of session events → fan out to attached clients.
    if (path === '/omp/bridge/events' && req.method === 'POST') {
      const b: any = decodedBridgeBody ?? await req.json().catch(() => ({}));
      const conn = ompBridge.get(ompBridgeIds.canonicalize(String(b?.id ?? '')));
      if (!conn) return new Response('unknown bridge', { status: 404 });
      if (ompBridge.isClosed(b?.epoch) || !conn.matchesEpoch(b?.epoch)) return new Response('closed bridge generation', { status: 410 });
      for (const ev of Array.isArray(b?.events) ? b.events : []) conn.ingest(ev);
      return json({ ok: true });
    }
    // Scoped send_file replacement, omp family: the bridge id selects a live omp session and
    // `surfaceExplicit` independently jails the path to its workspace.
    if (path === '/omp/bridge/send-file' && req.method === 'POST') {
      const b: any = await req.json().catch(() => ({}));
      const id = ompBridgeIds.canonicalize(String(b?.id ?? ''));
      const conn = ompBridge.get(id);
      if (!conn) return json({ ok: false, code: 'NOT_FOUND', error: 'unknown bridge' }, 404);
      const mc = hub.getConn('omp', id);
      if (!mc) return json({ ok: false, code: 'NOT_FOUND', error: 'bridge session is not open' }, 404);
      const result = await mc.surfaceExplicit(String(b?.path ?? ''));
      return json({ ok: result.ok, detail: result.detail }, result.ok ? 200 : 400);
    }
    // commands: the extension long-polls for actions to perform (inject prompt, abort, …).
    if (path === '/omp/bridge/commands' && req.method === 'GET') {
      const conn = ompBridge.get(ompBridgeIds.canonicalize(url.searchParams.get('id') ?? ''));
      if (!conn) return new Response('unknown bridge', { status: 404 });
      if (ompBridge.isClosed(url.searchParams.get('epoch')) || !conn.matchesEpoch(url.searchParams.get('epoch') ?? undefined)) return new Response('closed bridge generation', { status: 410 });
      const commands = await conn.takeCommands(req.signal);
      return json({ commands });
    }
    // status: is a session currently live-bridged? (used to gate attach + mark the roster live)
    if (path === '/omp/bridge/status' && req.method === 'GET') {
      return json({ bridged: ompBridge.has(ompBridgeIds.canonicalize(url.searchParams.get('id') ?? '')) });
    }
    // bye: identical teardown policy as pi — reload/unknown defer by the grace window,
    // quit/new/resume tear down now. See PiBridgeRegistry.bye.
    if (path === '/omp/bridge/bye' && req.method === 'POST') {
      const b: any = await req.json().catch(() => ({}));
      const id = ompBridgeIds.canonicalize(String(b?.id || (b?.sessionFile ? bridgeId(String(b.sessionFile)) : '')));
      const closing = ompBridge.get(id);
      if (closing?.matchesEpoch(b?.epoch)) for (const event of Array.isArray(b?.finalEvents) ? b.finalEvents : []) {
        if (event?.t === 'run-summary' || event?.t === 'status') closing.ingest(event);
      }
      ompBridge.closeEpoch(b?.epoch);
      if (typeof b?.epoch === 'string') piBridgePayloads.cancelEpoch(b.epoch);
      const reason = b?.reason ? String(b.reason) : undefined;
      if (id && closing?.matchesEpoch(b?.epoch)) ompBridge.bye(id, reason);
      return json({ ok: true });
    }

    // ── Source-development Claude hooks overlay ──
    // Packaged v1 returns 404 for every hook protocol leg. Source runs expose it only through the
    // explicit D14 development bypass, which sets COSYNCING_DEV_MODE before importing this module.
    if (path.startsWith('/claude/hook/') && !CLAUDE_HOOKS_DEV_ENABLED) {
      return new Response('Not found', { status: 404 });
    }
    // The in-session PreToolUse hook relays a permission/question here and BLOCKS for the phone's answer.
    // hello: a session announced itself (SessionStart) → adopt a pinned live conn so the roster shows synced.
    if (path === '/claude/hook/hello' && req.method === 'POST') {
      const b: any = await req.json().catch(() => ({}));
      const transcriptPath = String(b?.transcriptPath ?? '');
      if (!isClaudeTranscriptPathAllowed(transcriptPath)) return new Response('invalid transcriptPath', { status: 400 });
      const id = claudeSessionId(transcriptPath);
      await ensureClaudeHooksConn(id, transcriptPath, b);
      return json({ ok: true, id });
    }
    // request: ingest the relayed prompt + long-poll the decision. Returns {viewers:0} when no app is
    // attached (the hook then passes through to the terminal), {resolved:true,…} once the user answers,
    // or {resolved:false} so the hook re-posts (it owns the overall deadline / fail-open).
    if (path === '/claude/hook/request' && req.method === 'POST') {
      const b: any = await req.json().catch(() => ({}));
      const transcriptPath = String(b?.transcriptPath ?? '');
      const requestId = String(b?.requestId ?? '');
      if (!requestId || !isClaudeTranscriptPathAllowed(transcriptPath)) return json({ error: 'missing requestId or invalid transcriptPath' }, 400);
      const id = String(b?.id || claudeSessionId(transcriptPath));
      const conn = await ensureClaudeHooksConn(id, transcriptPath, b);
      const mc = hub.getConn('claude', id);
      if (!mc || mc.clientCount === 0) return json({ viewers: 0 }); // nobody watching → let the terminal handle it
      conn.ingestRequest({
        requestId,
        kind: b?.kind === 'question' ? 'question' : 'permission',
        toolName: b?.toolName ? String(b.toolName) : undefined,
        title: b?.title ? String(b.title) : undefined,
        detail: b?.detail ? String(b.detail) : undefined,
        toolInput: b?.toolInput,
        questions: b?.questions,
      });
      const decision = await conn.awaitDecision(requestId, 20000);
      if (!decision) return json({ resolved: false });
      if (decision.kind === 'permission') return json({ resolved: true, kind: 'permission', decision: decision.decision });
      if (decision.kind === 'answer') return json({ resolved: true, kind: 'answer', answers: decision.answers });
      return json({ resolved: true, kind: 'reject' });
    }
    // status: UserPromptSubmit (working) / Stop (idle) turn-boundary signal → live spinner on the synced session.
    if (path === '/claude/hook/status' && req.method === 'POST') {
      const b: any = await req.json().catch(() => ({}));
      const transcriptPath = String(b?.transcriptPath ?? '');
      const id = String(b?.id || (transcriptPath ? claudeSessionId(transcriptPath) : ''));
      if (!id || !transcriptPath) return json({ error: 'missing id/transcriptPath' }, 400);
      // Only update a session a phone is actually watching; don't spin up a pinned conn just for a status ping.
      const conn = claudeHooks.get(id);
      if (conn) conn.setStatus(b?.state === 'working' ? 'working' : 'idle');
      return json({ ok: true, tracked: !!conn });
    }
    if (path === '/claude/hook/bye' && req.method === 'POST') {
      const b: any = await req.json().catch(() => ({}));
      const id = String(b?.id ?? '');
      if (id) claudeHooks.bye(id, b?.reason ? String(b.reason) : undefined);
      return json({ ok: true });
    }

    if (path === '/api/agent-runtime-updates' && req.method === 'GET') {
      // ?fresh=1 bypasses the TTL cache and forces a real native probe (test/diagnostic control).
      const fresh = url.searchParams.get('fresh') === '1';
      const updates = (fresh ? undefined : runtimeUpdates.listFresh(runtimeUpdateStatusTtlMs))
        ?? await runtimeUpdates.refreshAll({ autoRestart: false });
      return json({ ok: true, updates });
    }

    if (path === '/api/agent-runtime-update-policy' && req.method === 'GET') {
      return json({ ok: true, codexUpdatePolicy: getCodexUpdatePolicy() });
    }

    if (path === '/api/agent-runtime-update-policy' && req.method === 'POST') {
      const body: any = await req.json().catch(() => ({}));
      if (body?.codexUpdatePolicy !== 'when-detached' && body?.codexUpdatePolicy !== 'when-idle') {
        return json({ error: 'codexUpdatePolicy must be when-detached or when-idle' }, 400);
      }
      setCodexUpdatePolicy(body.codexUpdatePolicy);
      const update = await runtimeUpdates.refresh('codex', { autoRestart: true });
      return json({ ok: true, codexUpdatePolicy: body.codexUpdatePolicy, update });
    }

    const runtimeRestartMatch = path.match(/^\/api\/agent-runtime-updates\/([^/]+)\/restart$/);
    if (runtimeRestartMatch && req.method === 'POST') {
      const body: any = await req.json().catch(() => ({}));
      if (body?.confirmRestart !== true) return json({ error: 'confirmRestart:true is required' }, 400);
      const agent = decodeURIComponent(runtimeRestartMatch[1] ?? '');
      try {
        const update = await runtimeUpdates.restartNow(agent);
        if (!update) return json({ error: `No managed runtime updater for ${agent}` }, 404);
        return json({ ok: true, update });
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 502);
      }
    }

    // Per-agent Codex sync enabler (D15) — decoupled from the deleted global control-mode picker (D13/D17).
    // Persists intent durably (D18) and schedules a one-time restart ONLY if the running broker's env
    // differs (FU-3). This is the replacement path the picker-delete step depends on.
    if (path === '/api/agents/codex/sync' && req.method === 'POST') {
      const body: any = await req.json().catch(() => ({}));
      if (typeof body?.enabled !== 'boolean') return json({ error: 'enabled:boolean is required' }, 400);
      if (body.enabled && process.platform === 'win32') {
        return json({ error: 'Codex terminal sync is not supported on Windows.' }, 409);
      }
      setAgentSyncEnabled('codex', body.enabled);
      const result = scheduleBrokerControlModeRestart(body.enabled);
      return json(
        {
          ok: true,
          agent: 'codex',
          enabled: body.enabled,
          ...result,
          message: result.restartRequired
            ? 'Codex sync setting saved; broker restart scheduled (the app may be unavailable for a few seconds).'
            : 'Codex sync setting saved.',
        },
        result.restartRequired ? 202 : 200,
      );
    }

    if (path === '/api/agents/codex/sync' && req.method === 'GET') {
      return json({ ok: true, agent: 'codex', enabled: process.env.COSYNCING_CODEX_SYNC_SERVER === '1' });
    }

    // Contributor-only Claude hooks status + mutation. Packaged v1 exposes no installation route.
    if (path === '/api/claude/hooks' && req.method === 'GET') {
      if (!CLAUDE_HOOKS_DEV_ENABLED) return new Response('Not found', { status: 404 });
      return json({ installed: claudeHooksInstalled(), settingsPath: claudeHooksSettingsPath(), brokerUrl: BROKER_URL });
    }
    if (path === '/api/claude/hooks' && req.method === 'POST') {
      if (!CLAUDE_HOOKS_DEV_ENABLED) return new Response('Not found', { status: 404 });
      const b: any = await req.json().catch(() => ({}));
      // Require an EXPLICIT action so a stray/empty POST can't silently edit ~/.claude/settings.json.
      if (b?.action === 'uninstall') { const r = uninstallClaudeHooks(); return json({ ok: true, installed: false, settingsPath: r.path }); }
      if (b?.action === 'install') { const r = installClaudeHooks({ brokerUrl: BROKER_URL }); return json({ ok: true, installed: true, settingsPath: r.path }); }
      return json({ error: "action must be 'install' or 'uninstall'" }, 400);
    }

    if (path === '/api/broker/restart' && req.method === 'POST') {
      const body: any = await req.json().catch(() => ({}));
      if (body?.confirmRestart !== true) return json({ error: 'confirmRestart:true is required' }, 400);
      const result = scheduleBrokerRestart();
      return json(
        {
          ok: true,
          ...result,
          message: 'Broker restart scheduled; the app may be unavailable for a few seconds.',
        },
        result.dryRun ? 200 : 202,
      );
    }


    if (path === '/api/broker/restart-all' && req.method === 'POST') {
      const body: any = await req.json().catch(() => ({}));
      if (body?.confirmRestart !== true) return json({ error: 'confirmRestart:true is required' }, 400);

      // Reviewed sequence: restart the independent Codex daemon synchronously so the response carries
      // its real result, then schedule the broker relaunch. Broker teardown replaces its OpenCode child;
      // restarting OpenCode explicitly here would disconnect attach clients twice.
      let codex: { ok: boolean; skipped?: boolean; reason?: string; error?: string };
      try {
        const version = await readCodexDaemonVersion();
        const health = !version ? inspectCodexDaemonHealth() : undefined;
        if (health?.state === 'unknown') throw new Error(health.detail);
        if ((!version || version.status !== 'running') && health?.state !== 'running') {
          codex = { ok: true, skipped: true, reason: 'Managed Codex daemon is not running; it was left stopped.' };
        } else {
          await runtimeUpdates.restartNow('codex');
          codex = { ok: true };
        }
      } catch (error) {
        codex = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      const opencodeManaged = (await readManagedOpencodeVersions().catch(() => ({ managed: false }))).managed;
      const brokerRestart = scheduleBrokerRestart();
      return json(
        {
          ok: codex.ok,
          partialFailure: !codex.ok,
          components: {
            codex,
            opencode: { strategy: 'broker-relaunch', restartsWithBroker: opencodeManaged },
            broker: { scheduled: brokerRestart.restartScheduled, dryRun: brokerRestart.dryRun },
          },
          message: `${codex.skipped ? 'Managed Codex was not running and was left stopped' : codex.ok ? 'Managed Codex restarted' : 'Codex restart failed'}; broker restart ${brokerRestart.dryRun ? 'recorded in dry-run' : 'scheduled'}.${opencodeManaged ? ' Managed OpenCode will be replaced with the broker.' : ''}`,
        },
        brokerRestart.dryRun ? 200 : 202,
      );
    }

    if (path === '/api/tokdash/usage' && req.method === 'GET') {
      return fetchTokdashUsage();
    }

    if (path === '/api/tokdash/quota' && req.method === 'GET') {
      try {
        return await tokdash.read(async (baseUrl) => {
          const data = await fetchTokdashQuota(baseUrl);
          return json({ ok: true, baseUrl, endpoint: '/api/quota', data });
        });
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 502);
      }
    }

    if (path === '/api/tokdash/quota-preference' && req.method === 'GET') {
      return json({ ok: true, enabled: getQuotaWarningsEnabled() });
    }

    if (path === '/api/tokdash/report' && req.method === 'GET') {
      const from = url.searchParams.get('from') ?? '';
      const to = url.searchParams.get('to') ?? '';
      if (!isTokdashReportDate(from) || !isTokdashReportDate(to)) {
        return json(
          { ok: false, code: 'BAD_PARAM', error: 'from and to must be YYYY-MM-DD dates' },
          400,
        );
      }
      const window = { from, to };
      const today = new Date().toISOString().slice(0, 10);
      // Bounded before anything upstream is touched. Each distinct window is a full Tokdash scan,
      // so an unbounded range is both an unbounded cost and an unbounded cache key space.
      const refused = checkTokdashReportWindow(window, today);
      if (refused !== null) {
        return json({ ok: false, code: 'BAD_PARAM', error: refused }, 400);
      }
      try {
        const { baseUrl, entry, servedFromCache } = await tokdash.read(async (baseUrl) => ({
          baseUrl, ...await tokdashReports(baseUrl).read(window),
        }));
        // Project names are owner-only. The route stays observe-scoped because the counts are what
        // a paired device came for; it is the Amber facet that narrows, not the whole report.
        const owned = principal?.kind === 'owner';
        return json({
          ok: true,
          baseUrl,
          recapUrl: tokdashRecapUrl(process.env.COSYNCING_TOKDASH_WEB_URL, owned),
          cachedAt: entry.cachedAt,
          // Lets a device whose clock differs work out the reading's age.
          servedAt: Date.now(),
          servedFromCache,
          data: owned ? entry.report : withoutProjectNames(entry.report),
        });
      } catch (error) {
        // A reason code, never the upstream string — the same rule the module applies to a refused
        // facet. An upstream message can carry the Tokdash URL, a SQLite path, or a row of data,
        // and none of that belongs in an answer this route hands to an observer.
        console.warn(`${LOG_PREFIX} tokdash report read failed:`,
          error instanceof Error ? error.message : String(error));
        return json({ ok: false, error: 'upstream-unavailable' }, 502);
      }
    }

    if (path === '/api/tokdash/quota-preference' && req.method === 'POST') {
      const body = await req.json().catch(() => ({})) as any;
      if (typeof body?.enabled !== 'boolean') {
        return json({ ok: false, code: 'BAD_PARAM', error: 'enabled must be a boolean' }, 400);
      }
      setQuotaWarningsEnabled(body.enabled);
      await reconcileTokdashQuota();
      return json({ ok: true, enabled: getQuotaWarningsEnabled() });
    }

    if (path === '/api/broker/health' && req.method === 'GET') {
      return json({
        ok: true,
        machine: MACHINE,
        principal: principal?.kind === 'peer'
          ? { kind: 'peer', roles: [...principal.roles].sort() }
          : { kind: 'owner' },
        features: {
          httpWorkspaceBrowsing: HTTP_WORKSPACE_BROWSING_ENABLED,
          // What browsing covers, also while it is off, so that a client can say so before turning it on.
          httpFilesOutsideWorkspace: !!FILE_REACH,
          pins: true,
        },
        ...healthWithSecurityState(),
      });
    }

    if (
      path === '/api/broker/features/workspace-browsing' &&
      req.method === 'GET'
    ) {
      return json({
        ok: true,
        enabled: HTTP_WORKSPACE_BROWSING_ENABLED,
        ownerOperationsAvailable: principal?.kind !== 'peer',
      });
    }

    if (
      path === '/api/broker/features/workspace-browsing' &&
      req.method === 'POST'
    ) {
      const body = await req.json().catch(() => ({})) as any;
      if (typeof body?.enabled !== 'boolean') {
        return json({
          ok: false,
          code: 'BAD_PARAM',
          error: 'enabled must be a boolean',
        }, 400);
      }
      if (body.enabled && body.confirmRemoteFileAccess !== true) {
        return json({
          ok: false,
          code: 'BAD_PARAM',
          error: 'confirmRemoteFileAccess:true is required when enabling workspace browsing',
        }, 400);
      }
      if (body.enabled === HTTP_WORKSPACE_BROWSING_ENABLED) {
        return json({
          ok: true,
          enabled: body.enabled,
          active: HTTP_WORKSPACE_BROWSING_ENABLED,
          restartRequired: false,
          message: 'Workspace browsing setting is unchanged.',
        });
      }
      try {
        setHttpWorkspaceBrowsingEnabled(body.enabled);
      } catch (error) {
        return json({
          ok: false,
          code: 'PERSISTENCE_FAILED',
          error: error instanceof Error
            ? error.message
            : 'broker configuration could not be updated',
        }, 409);
      }
      const restart = scheduleBrokerRestart();
      return json(
        {
          ok: true,
          enabled: body.enabled,
          active: HTTP_WORKSPACE_BROWSING_ENABLED,
          ...restart,
          message: body.enabled
            ? 'Workspace browsing enabled; broker restart scheduled.'
            : 'Workspace browsing disabled; broker restart scheduled.',
        },
        restart.dryRun ? 200 : 202,
      );
    }

    if (path === '/api/broker/update' && req.method === 'GET') {
      const refresh = url.searchParams.get('refresh') === '1';
      return json({ ok: true, update: await brokerUpdateChecker.inspect({ refresh }) });
    }

    if (path === '/api/broker/update' && req.method === 'POST') {
      const body = await req.json().catch(() => ({})) as { manifestUrl?: unknown };
      const manifestUrl = body.manifestUrl === undefined ? undefined : String(body.manifestUrl).trim();
      if (manifestUrl !== undefined) {
        return json({
          ok: false,
          code: 'BAD_PARAM',
          error: 'manifestUrl overrides are available only to the local operator CLI',
        }, 400);
      }
      const update = await brokerUpdateChecker.inspect({ refresh: true });
      if (update.status !== 'update-available' || !update.latestVersion) {
        return json({
          ok: true,
          accepted: false,
          update,
          message: update.status === 'current'
            ? 'The broker is already current.'
            : 'The signed release channel is unavailable; the broker was not changed.',
        });
      }
      const handoff = await triggerBrokerUpdate({
        buildInfo: BUILD_INFO,
        service: SERVICE_BOUNDARY,
        executablePath: APPLICATION_IDENTITY.applicationPath,
        ...(APPLICATION_IDENTITY.runtimePath ? { runtimePath: APPLICATION_IDENTITY.runtimePath } : {}),
        stateHome: setupStateHome(),
        cacheRoot: artifactCacheRoot(),
        userHome: os.homedir(),
      }, update.latestVersion);
      return json(
        { ok: handoff.status === 'accepted', accepted: handoff.status === 'accepted', update, handoff },
        handoff.status === 'accepted' ? 202 : handoff.status === 'blocked' ? 409 : 500,
      );
    }

    // --- In-app update management ---------------------------------------------------------
    // Reads are sanitized discovery for anyone who may already watch this machine. Committing
    // something is a durable job that re-checks the pairing, the pinned release, and the reviewed
    // effects inside the mutation window. Nothing here accepts a URL, a filesystem path, or a
    // command line: a request names components and an immutable release identity, and the
    // broker resolves everything else from the signed channel it already trusts.
    if (path === '/api/broker/updates' && req.method === 'GET') {
      // A delegated commit that this process never saw finish has no other witness, so the
      // read that renders the Updates screen is where an expired handoff gets settled. The
      // alternative is a screen that keeps saying "updating" about an update that failed.
      reconcileInterruptedUpdates(updateManagement.dependencies);
      const cached = await brokerUpdateChecker.inspect({ refresh: url.searchParams.get('refresh') === '1' });
      return json({
        ok: true,
        inventory: updateInventory(
          updateManagement.dependencies, channelObservation(cached),
        ),
      });
    }
    if (path === '/api/broker/updates/check' && req.method === 'GET') {
      return json({ ok: true, check: await updateCheck(updateManagement.dependencies) });
    }
    if (path === '/api/broker/updates/history' && req.method === 'GET') {
      return json({ ok: true, history: updateHistory(updateManagement.dependencies) });
    }
    if (path === '/api/broker/updates/plans' && req.method === 'POST') {
      const caller = updateManagementCaller(principal);
      const parsed = parseUpdatePlanRequestBody(await req.json().catch(() => undefined));
      if (!caller) return json({ ok: false, code: 'BAD_PARAM', error: 'authenticated principal required' }, 401);
      if (!parsed) {
        return json({
          ok: false,
          code: 'BAD_PARAM',
          error: 'releaseId and components are required; components accepts broker and/or client',
        }, 400);
      }
      return updateManagementResponse(await createUpdatePlan(updateManagement.dependencies, caller, parsed),
        (plan) => ({ plan }));
    }
    if (path === '/api/broker/updates/jobs' && req.method === 'POST') {
      const caller = updateManagementCaller(principal);
      const parsed = parseUpdateJobSubmissionBody(await req.json().catch(() => undefined));
      if (!caller) return json({ ok: false, code: 'BAD_PARAM', error: 'authenticated principal required' }, 401);
      if (!parsed) {
        return json({ ok: false, code: 'BAD_PARAM', error: 'planId and idempotencyKey are required' }, 400);
      }
      return updateManagementResponse(await createUpdateJob(updateManagement.dependencies, caller, parsed),
        (job) => ({ job }));
    }
    // Older clients use a successful empty list to show the normal update action.
    if (path === '/api/broker/update-grants' && req.method === 'GET') {
      return json({ ok: true, grants: [], requests: [] });
    }
    if ((req.method === 'POST' && (path === '/api/broker/update-grants' || path === '/api/broker/update-grants/request'))
        || (req.method === 'DELETE' && path.match(/^\/api\/broker\/update-grants\/([^/]+)$/))) {
      return json({ ok: false, error: 'Updates use device pairing. Manage access in Paired devices.' }, 410);
    }
    const updateJobPath = path.match(/^\/api\/broker\/updates\/jobs\/([^/]+)$/);
    if (updateJobPath && req.method === 'GET') {
      const caller = updateManagementCaller(principal);
      if (!caller) return json({ ok: false, code: 'BAD_PARAM', error: 'authenticated principal required' }, 401);
      return updateManagementResponse(readUpdateJob(updateManagement.dependencies, caller, decodeURIComponent(updateJobPath[1]!)),
        (job) => ({ job }));
    }
    const updateJobApply = path.match(/^\/api\/broker\/updates\/jobs\/([^/]+)\/apply$/);
    if (updateJobApply && req.method === 'POST') {
      const caller = updateManagementCaller(principal);
      const parsed = parseUpdateApplyRequestBody(await req.json().catch(() => undefined));
      if (!caller) return json({ ok: false, code: 'BAD_PARAM', error: 'authenticated principal required' }, 401);
      if (!parsed) return json({ ok: false, code: 'BAD_PARAM', error: 'idempotencyKey is required' }, 400);
      return updateManagementResponse(await applyUpdateJob(updateManagement.dependencies, caller,
        decodeURIComponent(updateJobApply[1]!), parsed), (job) => ({ job }));
    }
    const updateJobCancel = path.match(/^\/api\/broker\/updates\/jobs\/([^/]+)\/cancel$/);
    if (updateJobCancel && req.method === 'POST') {
      const caller = updateManagementCaller(principal);
      if (!caller) return json({ ok: false, code: 'BAD_PARAM', error: 'authenticated principal required' }, 401);
      return updateManagementResponse(cancelUpdateJob(updateManagement.dependencies, caller,
        decodeURIComponent(updateJobCancel[1]!)), (job) => ({ job }));
    }

    if (path === '/api/health') {
      const publicHealth = {
        ok: true,
        product: PRODUCT_IDENTITY.productName,
        version: BUILD_INFO.version,
      };
      if (TOKEN && !credentialAuthenticated(principal)) return json(publicHealth);
      return json({
        ...publicHealth,
        commit: BUILD_INFO.commit,
        // Version and commit are for humans; neither identifies an ARTIFACT. A release cycle shares one
        // semver, and two binaries built from one commit still differ across dirty/clean, target, packaged,
        // and build date. `buildFingerprint` is the one definition of "which build is this" — setup's
        // post-commit check recomputes this exact string for the build it installed, so a previous build
        // that survived a binary replacement and kept the port cannot answer as the new one.
        buildFingerprint: buildFingerprint(BUILD_INFO),
        contract: BROKER_CONTRACT,
        machine: MACHINE,
        healthStatus: latestBrokerHealth.status,
        healthCheckedAt: latestBrokerHealth.checkedAt,
        ...brokerControlModeState(),
      });
    }

    const agentModels = path.match(/^\/api\/agents\/([^/]+)\/models$/);
    if (agentModels && req.method === 'GET') {
      const tool = decodeURIComponent(agentModels[1]!);
      const backend = registry.get(tool);
      if (!backend) return json({ error: `unknown tool: ${tool}` }, 404);
      if (!backend.listModels) {
        return json(
          { error: 'model selection is unavailable for this agent', code: 'NOT_SUPPORTED' },
          501,
        );
      }
      try {
        return json({
          tool,
          models: await modelCatalogForCreation(backend),
          refreshedAt: Date.now(),
        });
      } catch (error) {
        return json(
          {
            error: 'model catalog refresh failed',
            code: 'MODEL_CATALOG_UNAVAILABLE',
          },
          503,
        );
      }
    }

    const agentModes = path.match(/^\/api\/agents\/([^/]+)\/modes$/);
    if (agentModes && req.method === 'GET') {
      const tool = decodeURIComponent(agentModes[1]!);
      const backend = registry.get(tool);
      if (!backend) return json({ error: `unknown tool: ${tool}` }, 404);
      if (!backend.listModes) {
        return json({ error: 'creation modes are unavailable for this agent', code: 'NOT_SUPPORTED' }, 501);
      }
      try {
        return json({ tool, modes: await modeCatalogForCreation(backend), refreshedAt: Date.now() });
      } catch {
        return json({ error: 'mode catalog refresh failed', code: 'MODE_CATALOG_UNAVAILABLE' }, 503);
      }
    }

    if (path === '/api/agents' && req.method === 'GET') {
      // D16: /api/agents advertises ABILITY (capabilities); live per-session state rides `control`.
      // `syncEnabled` is the persisted per-agent enablement (AgentSyncEnablement) the Settings toggle
      // reflects — only Codex has an explicit enable today (OpenCode auto-serves, Pi probes its extension).
      const codexSyncEnabled = process.env.COSYNCING_CODEX_SYNC_SERVER === '1';
      // The roster decodes as ONE list on the client, so an agent carrying a
      // kind an older client cannot parse costs it EVERY agent rather than
      // just that row. Each client is therefore sent only the agents it can
      // decode, judged against the revision it declared. A client that
      // declares nothing is treated as the oldest possible one — see
      // `parseAgentRosterClientRevision`.
      const agentVisibility = rosterVisibility(registry.list(), parseAgentRosterClientRevision(url.searchParams));
      const visible = registry.list().filter((b) => agentVisibility.tools.has(b.id));
      const agents = await Promise.all(
        visible.map(async (b) => ({
          id: b.id,
          displayName: b.displayName,
          capabilities: b.capabilities,
          // Static surface, separate from the live readiness probe below.  A
          // false value means Observe-only by design; it must not be diagnosed
          // as a failed creation runtime.
          supportsCreateSession: typeof b.createSession === 'function',
          canCreateSession:
            typeof b.createSession === 'function' &&
            // The latest discovery leg's answer, not a fresh probe: Create itself re-checks.
            registry.nativeInstalled(b.id) !== false &&
            (typeof b.canCreateSession === 'function' ? await Promise.resolve(b.canCreateSession()).catch(() => false) : true),
          canSelectModelAtCreation: typeof b.listModels === 'function',
          canSelectPermissionModeAtCreation: typeof b.listModes === 'function',
          // Every session can be renamed in cosyncing. Adapters with renameSession additionally
          // persist that title in the native tool; the generic fallback is a broker display alias.
          canRenameDisplay: true,
          canRenameNative:
            typeof b.renameSession === 'function' &&
            (typeof b.canRenameNative === 'function' ? await Promise.resolve(b.canRenameNative()).catch(() => false) : true),
          canFork:
            typeof b.forkSession === 'function' &&
            (typeof b.canForkSession === 'function' ? await Promise.resolve(b.canForkSession()).catch(() => false) : true),
          canClone: typeof b.cloneSession === 'function',
          // Command-surface export availability = adapter hook presence AND the reviewed R2 registry
          // (per-tier default-deny is still enforced at the export route). Never an agent-name branch.
          canTranscriptExport: typeof b.exportTranscript === 'function' && !!getR2Action('transcriptExport'),
          ...(b.id === 'codex' ? { syncEnabled: codexSyncEnabled } : {}),
        })),
      );
      return json(agents);
    }

    if (path === '/api/machines/resolve' && req.method === 'GET') {
      const machineId = url.searchParams.get('machineId')?.trim() ?? '';
      const tool = url.searchParams.get('tool')?.trim() ?? '';
      const sessionId = url.searchParams.get('sessionId')?.trim() ?? '';
      if (!machineId || !tool || !sessionId || [machineId, tool, sessionId].some((value) => value.length > 1000)) {
        return json({ ok: false, code: 'BAD_PARAM', error: 'machineId, tool, and sessionId are required' }, 400);
      }
      const resolution = resolveMachineSession(
        await discoverMachineRosters(
          rosterVisibility(registry.list(), parseAgentRosterClientRevision(url.searchParams)),
        ),
        { machineId, tool, sessionId },
      );
      const status = resolution.ok
        ? 200
        : resolution.status === 'not-found'
          ? 404
          : resolution.status === 'ambiguous'
            ? 409
            : 503;
      return json(resolution, status);
    }

    if (path === '/api/machines' && req.method === 'GET') {
      return json({
        ok: true,
        ...(await discoverMachineRosters(
          rosterVisibility(registry.list(), parseAgentRosterClientRevision(url.searchParams)),
        )),
      });
    }

    if (path === '/api/session-roster-deltas' && req.method === 'GET') {
      try {
        const afterRaw = url.searchParams.get('after') ?? '0';
        const waitRaw = url.searchParams.get('waitMs') ?? '0';
        const rawWindow = url.searchParams.get('window');
        const after = Number(afterRaw);
        const requestedWaitMs = Number(waitRaw);
        if (!Number.isSafeInteger(after) || after < 0) throw new Error('after must be a non-negative integer');
        if (!Number.isSafeInteger(requestedWaitMs) || requestedWaitMs < 0) throw new Error('waitMs must be a non-negative integer');
        const windowMs = parseSessionWindowMs(rawWindow);
        // Deltas carry the same visibility as the snapshot they update, or they
        // undo it: a client correctly served no Kimi sessions in its snapshot
        // would be handed one by the next delta that mentioned a Kimi session,
        // and from then on hold a row for an agent it was told does not exist.
        const deltaVisibility = rosterVisibility(registry.list(), parseAgentRosterClientRevision(url.searchParams));
        const deadline = performance.now() + Math.min(requestedWaitMs, 25_000);
        const releaseWindow = retainRosterWindow(windowMs);
        const revisionStore = rosterRevisionForWindow(windowMs);
        const disconnect = requestedWaitMs > 0 ? connectRosterPoll(windowMs) : () => {};
        let batch;
        try {
          // Discovery may outlive this request. Its shared work cannot hold a
          // cancelled client, and an unchanged reconcile consumes only the
          // original deadline rather than answering an empty poll immediately.
          const reconcile = safetyReconcileRoster(windowMs, attentionClock.now());
          if (requestedWaitMs === 0) await reconcile;
          else void reconcile.catch((error: unknown) => {
            console.warn(`${LOG_PREFIX} roster safety reconciliation failed: ${String(error)}`);
          });
          for (;;) {
            const now = attentionClock.now();
            ageRosterWindow(windowMs, now);
            batch = revisionStore.eventsAfter(after);
            const remaining = deadline - performance.now();
            if (batch.resetRequired || batch.deltas.length > 0 || remaining <= 0 || req.signal.aborted) break;
            const expiresAt = windowMs === undefined ? undefined : rosterWindowExpiresAt.get(windowMs);
            await revisionStore.waitAfter(after, Math.min(remaining, expiresAt === undefined ? remaining : Math.max(0, expiresAt - now)), req.signal);
          }
        } finally {
          disconnect();
          releaseWindow();
        }
        // The batch REVISION is deliberately not rewritten when deltas are
        // dropped. It is the roster's own counter, shared by every client, and
        // advancing the cursor past an event this client must never see is
        // exactly right — there is nothing for it to come back for.
        //
        // What keeps a client consistent across a change in what it can see is
        // the SNAPSHOT, which is where its cursor comes from: `/api/sessions`
        // answers with the roster revision it was built at, filtered by the same
        // visibility, and the client polls from there. A build that declares a
        // different revision takes its own snapshot before its first poll, so
        // its cursor is established under the projection it will be served. The
        // journal itself makes no promise here — a complete one answers `after=0`
        // with deltas from revision 1 rather than demanding a reset — which is
        // exactly why the snapshot, not the cursor value, is what establishes
        // the baseline.
        return json({ ...batch, deltas: visibleSessions(batch.deltas, deltaVisibility) });
      } catch (error) {
        return json({ ok: false, code: 'BAD_PARAM', error: error instanceof Error ? error.message : String(error) }, 400);
      }
    }

    if (path === '/api/sessions' && req.method === 'GET') {
      // Optional per-device time window (?window=7d|1m|2m|6m|all): a phone loading 1.5k+ sessions over
      // the tailnet was starving, so a device can ask for only recently-active sessions (non-idle always
      // kept — see filterSessionsByWindow). ETag → 304 skips the whole body when the roster is unchanged
      // between polls; gzip otherwise takes the ~2 MB payload to ~200 KB. Both matter at the ~6s poll.
      const rawWindow = url.searchParams.get('window');
      // Sessions are filtered by the SAME decision as `/api/agents`, and the
      // representation cache is keyed by it — see `roster-visibility.ts` for why
      // all three have to agree.
      const visibility = rosterVisibility(registry.list(), parseAgentRosterClientRevision(url.searchParams));
      let windowMs: number | undefined;
      try { windowMs = parseSessionWindowMs(rawWindow); }
      catch (error) { return json({ ok: false, code: 'BAD_PARAM', error: String(error) }, 400); }
      const releaseWindow = retainRosterWindow(windowMs);
      try {
        const windowKey = rosterRepresentationKey(rosterWindowKey(rawWindow), visibility);
        const requestNow = attentionClock.now();
        const force = url.searchParams.get('refresh') === '1';
        const cached = rosterRepresentations.get(windowKey);
        const revisionStore = rosterRevisionForWindow(windowMs);
        const cutoffExpired =
          cached?.expiresAt !== undefined && requestNow >= cached.expiresAt;
        if (
          cached !== undefined &&
          rosterRepresentationIsReusable(cached, {
            force,
            revision: revisionStore.revision,
            now: requestNow,
          }) &&
          ifNoneMatchMatches(req.headers.get('if-none-match'), cached.etag)
        ) {
          return new Response(null, {
            status: 304,
            headers: {
              etag: cached.etag,
              'cache-control': 'no-cache',
              vary: 'accept-encoding',
            },
          });
        }
        // Revision 23 introduced the completeness flag AND the early answer that
        // makes it necessary. A caller that predates it reads every roster as an
        // authoritative replacement, so serving it a mid-sweep partial would show
        // the sessions a slow adapter has not reported yet as deleted ones. It
        // waits for the sweep, which is what it did before any of this existed.
        ageRosterWindow(windowMs, requestNow);
        const roster = cutoffExpired && cached?.complete && !force
          ? { rows: revisionStore.snapshot(), coverage: ROSTER_COVERAGE_COMPLETE }
          : await discoverLocalRoster(
            force,
            windowMs,
            requestNow,
            parseAgentRosterClientRevision(url.searchParams) >= CLIENT_REVISION_WITH_ROSTER_COMPLETENESS,
          );
        const responseNow = attentionClock.now();
        ageRosterWindow(windowMs, responseNow);
        const sessions = filterSessionsByWindow(
          visibleSessions(roster.rows, visibility),
          windowMs,
          responseNow,
          pins.includes,
        );
        const data: LocalRosterResponse = {
          machine: MACHINE,
          machineId: MACHINE,
          generatedAt:
            cutoffExpired
              ? requestNow
              : revisionStore.changedAt || cached?.data.generatedAt || requestNow,
          revision: revisionStore.revision,
          sessions,
          // Coverage of the SWEEP, not of the window filter above. Rows dropped
          // for being outside the requested window are exactly what the client
          // asked for and say nothing about whether discovery finished.
          complete: roster.coverage.kind === 'complete',
        };
        const response = jsonMaybe(req, data, { etag: true, cacheControl: 'no-cache' });
        const etag = response.headers.get('etag');
        if (etag) {
          rosterRepresentations.set(windowKey, {
            revision: revisionStore.revision,
            etag,
            complete: data.complete,
            expiresAt: sessionWindowRepresentationExpiry(sessions, windowMs, pins.includes),
            data,
          });
        }
        return response;
      } finally { releaseWindow(); }
    }

    // Static mounts. These sit BELOW every dynamic route above (first match wins), so they can never
    // shadow /api/*, the WS upgrade `^/api/sessions/:tool/:id/stream$`, /api/transport/*, /pi/bridge/*,
    // or /claude/hook/*. Same-origin serving of the web clients — no CORS is or should be involved.

    // Web-update handoff page (N3b). Deliberately a SIBLING of /cosy/, not a child: the app's service
    // worker is registered at /cosy/, so a document under that prefix would be one of its controlled
    // clients and the waiting replacement could never activate. See web-handoff.ts. Matched before the
    // mount only for readability — `/cosy-handoff` is neither `/cosy` nor prefixed by `/cosy/`.
    if (path === WEB_HANDOFF_PATH) return serveWebHandoff(applyCoi);

    // The one mount of the Flutter web build (R16). `/cosy` is what setup prints, what the tailnet Serve
    // route advertises, and what stays in the address bar — so it IS the mount rather than an alias
    // redirecting onto one. The bare form canonicalizes to the trailing-slash form so the shell's relative
    // asset URLs resolve under /cosy/. Ordinary query state survives, but retired credential parameters are
    // stripped so an old bookmarked URL cannot keep a long-lived secret in browser/proxy logs.
    if (path === APP_PATH) {
      const redirectParams = new URLSearchParams(url.searchParams);
      redirectParams.delete('token');
      redirectParams.delete('peerToken');
      const query = redirectParams.toString();
      return new Response(null, {
        status: 301,
        headers: { location: `${APP_MOUNT_PATH}${query ? `?${query}` : ''}` },
      });
    }
    if (path.startsWith(APP_MOUNT_PATH)) return serveFlutter(path.slice(APP_MOUNT_PATH.length));

    // There is no /app. It was the mount until R16 and is now an unknown path like any other: a plain 404,
    // never a redirect. Same reasoning as the retired /poc-ui mount below — a redirect claims the surface
    // still exists somewhere, and nothing has shipped that could still be asking for it.

    // The PoC UI mount is GONE (R9). Its unlock prompt was a DOM overlay painted over an already-rendered
    // shell, not an auth boundary, so an unauthenticated tailnet or local caller could read whatever it drew
    // by deleting one node. There is no redirect: /poc-ui falls through to the same 404 as any unknown path,
    // because a redirect would claim the surface still exists somewhere.

    // Bare root redirects to the Flutter app (D5). Root asset paths (e.g. /app.js) are not served.
    // See docs/architecture/monorepo.md.
    if (path === '/') return new Response(null, { status: 302, headers: { location: APP_MOUNT_PATH } });
    return new Response('Not found', { status: 404 });
  })),
  error(error) {
    // Bun's default development response includes source context. Keep unexpected request failures
    // content-free on the wire and in the ordinary log stream.
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`${LOG_PREFIX} unhandled request error: ${detail}`);
    if (!BUILD_INFO.packaged && error instanceof Error && error.stack) {
      console.error(error.stack);
    }
    return new Response('internal server error', {
      status: 500,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  },
  websocket: {
    ...HISTORY_WEBSOCKET_OPTIONS,
    // Long sessions legitimately carry full inline artifacts in the initial broker -> app history
    // frame. `maxPayloadLength` is inbound-only, so the load-bearing outbound guardrail here is
    // `backpressureLimit` plus `closeOnBackpressureLimit:true`: if a full history frame still exceeds
    // the stopgap limit, the socket fails visibly instead of pretending the attach succeeded with a
    // partial record. Compression is opportunistic; image/base64-heavy histories may not shrink much.
    // Target design: docs/architecture/client-ui.md
    async open(ws) {
      if (!socketPrincipalActive(ws)) {
        ws.close(4401, 'peer credential revoked');
        return;
      }
      if (ws.data.connectionCheck) {
        sendJson(ws, { kind: 'connection-check', ...ws.data.connectionCheck, compatibility: ws.data.compatibility });
        ws.close(1000, 'Connection check complete');
        return;
      }
      registerPeerSocket(ws);
      const { tool, id, reason, expectedOwnerRevision, since: requestedSince, artifactMode } = ws.data;
      const historyBootstrapAbort = new AbortController();
      ws.data.historyBootstrapAbort = historyBootstrapAbort;
      const sessionOptionsAbort = new AbortController();
      ws.data.sessionOptionsAbort = sessionOptionsAbort;
      const historyBootstrapActive = (): boolean =>
        !historyBootstrapAbort.signal.aborted
        && ws.readyState === 1
        && ws.data.historyBootstrapAbort === historyBootstrapAbort;
      const requireHistoryBootstrapActive = (): void => {
        if (!historyBootstrapActive()) throw new HistoryBootstrapCancelled();
      };
      let mode = ws.data.mode;
      const compatibility = ws.data.compatibility ?? evaluateBrokerClientCompatibility();
      // Older clients do not retain/reload pending result slots. A complete attach snapshot
      // lets them see completions they missed, while keeping their existing rendering contract.
      const slotAware = (compatibility.client?.revision ?? 0) >= 28;
      // This socket's history egress shape, and the decoded size of a row in
      // it: every frame bound for this socket measures what it will actually
      // send, through the same transform that sends it — built without storing
      // anything, since the bound sizes rows it may then trim away.
      const historyEgress = (message: AgentMessage): AgentMessage =>
        historyEgressMessage(
          tool,
          id,
          artifactMode,
          message,
          undefined,
          ws.data.artifactAuthorization,
          'measure',
        );
      const deliveredDecodedBytes = (message: AgentMessage): number =>
        estimatedClientDecodedBytes(historyEgress(message));
      const sendRaw: Client = (ev) => {
        if (!historyBootstrapActive()) return;
        if (!slotAware && ev.kind === 'message' && isPendingToolSlot(ev.message)) return;
        if (ev.kind === 'message' && !canSendBackgroundMessage(ev.message, compatibility.client?.revision ?? 0)) return;
        try {
          const prepared =
            ev.kind === 'message'
              ? {
                ...ev,
                message: refMessage(
                  tool,
                  id,
                  artifactMode,
                  ev.message,
                  undefined,
                  ws.data.artifactAuthorization,
                ),
              }
              : ev.kind === 'history'
                ? {
                  ...ev,
                  messages: refMessages(
                    tool,
                    id,
                    artifactMode,
                    slotAware ? ev.messages : ev.messages.filter((row) => !isPendingToolSlot(row)),
                    undefined,
                    ws.data.artifactAuthorization,
                  ),
                }
                : ev.kind === 'session' && ws.data.mc
                  ? hub.sessionDetailFrame(
                    ws.data.mc,
                    ws.data.credentialAuthenticated && !compatibility.readOnly,
                    decorateSession(ev.info),
                    compatibility.readOnly || ws.data.observeRequested === true,
                  )
                : ev;
          const status = sendJson(ws, prepared);
          if (status === 0) {
            try {
              ws.close(1011, 'websocket send dropped');
            } catch {
              /* already closed */
            }
          }
        } catch {
          /* socket closed */
        }
      };
      try {
        sendRaw({
          kind: 'hello',
          broker: { version: BUILD_INFO.version, contract: { ...BROKER_CONTRACT } },
          ...(ws.data.clientVersion ? { clientVersion: ws.data.clientVersion } : {}),
          compatibility,
        });
        if (compatibility.readOnly) {
          sendRaw({
            kind: 'notice',
            // A DECLARED read-only attach is not an incompatibility, and saying
            // so would send the user chasing a version mismatch that does not
            // exist. The negotiated status is what distinguishes them — and a
            // socket can be BOTH, in which case the incompatibility wins,
            // because that is the one the user can act on.
            message: ws.data.readOnlyRequested
              && compatibility.status !== 'hard-incompatible'
              ? `This session is read-only. ${compatibility.reason}`
              : `This client and broker are incompatible; the session is read-only. ${compatibility.reason}`,
          });
        }
        let mc: ManagedConn;
        try {
          // The Hub call is the single atomic ownership decision: it joins a pinned/driving/live
          // owner, dedupes concurrent restores onto one in-flight attach, and otherwise asks the
          // adapter — which arbitrates the reason (restore fails closed, takeover keeps its policy).
          mc = mode === 'resume' && reason === 'join-existing'
            ? hub.joinExisting(tool, id, expectedOwnerRevision!)
            : await hub.ensure(tool, id, mode, reason);
        } catch (err) {
          // A DENIED reason-tagged drive attach answers with a structured conflict frame and
          // continues as an Observe-class attach on the SAME socket, so the client keeps its
          // provenance and shows honest ownership instead of a reconnect loop.
          //
          // This must stay AHEAD of the generic live fallback below. That fallback exists for
          // eligibility that changed under an unattended live attach, and it absorbs the refusal
          // silently — correct when nobody asked for anything, wrong when a user pressed Take
          // over. Ordered the other way, a refused takeover is downgraded to Observe and the user
          // is told nothing about why the thing they explicitly asked for did not happen.
          if ((mode === 'resume' || mode === 'live') && reason) {
            const message = err instanceof Error ? err.message : String(err);
            // The ACTUAL requested mode: a takeover is refused as the live attach it was, and a
            // client that reads this frame to decide what to retry must not be told 'resume'.
            sendRaw({ kind: 'attach-conflict', requestedMode: mode, reason, code: driveAttachRefusalCode(err), message });
            mode = undefined;
            ws.data.mode = undefined; // close() must release the fallback owner's bare key
            mc = await hub.ensure(tool, id);
          } else if (mode === 'live' && isOwnershipConflictError(err)) {
            // Live eligibility can change between the roster/create response
            // and socket open. Fall back to the bare Observe owner on the SAME
            // socket; the authoritative session frame disarms the client's
            // retained live mode, preventing a reconnect loop.
            //
            // The refusal is still the drive-ownership conflict a reason-tagged
            // attach is told about, and it goes out in the same frame, so the
            // client can say why it is read-only instead of leaving a user who
            // reopened their own Drive to guess. `reason` is the one the client
            // sent: none. The frame and its codes are unchanged.
            const message = err instanceof Error ? err.message : String(err);
            sendRaw({ kind: 'attach-conflict', requestedMode: mode, reason: '', code: driveAttachRefusalCode(err), message });
            mode = undefined;
            ws.data.mode = undefined;
            mc = await hub.ensure(tool, id);
          } else {
            // A mode-only resume preserves the legacy error+close contract for older clients.
            throw err;
          }
        }
        // If the socket closed during the (up to ~4s) attach, close() already ran with no
        // client registered, so it could not arm eviction. Release now and bail — otherwise
        // we'd add a phantom client to a dead socket that never disconnects (permanent leak).
        if (ws.readyState !== 1) {
          hub.releaseAttached(tool, id, mode, mc);
          return;
        }
        requireHistoryBootstrapActive();
        ws.data.mc = mc;
        const since = slotAware || !mc.conn.historyUsesToolSlots ? requestedSince : undefined;
        // Buffer live messages until history is delivered: guarantees history-then-live
        // order with no gap and no lost messages during the getHistory() round-trip (B2).
        let historyDone = false;
        const queue: WireEvent[] = [];
        const client: Client = (ev) => (historyDone ? sendRaw(ev) : queue.push(ev));
        client.historyEgress = historyEgress;
        // Once this socket knows the paging route refuses its source, a hub
        // resync must not hand it a page boundary to release rows against.
        client.historyPagingRefused = () =>
          Boolean(ws.data.historyPagingUnavailableSource)
          || ws.data.historyPagingUnavailableWithoutIdentity === true;
        client.onManagedConnChanged = (next) => {
          // Hub wrapper folds preserve this WebSocket. Retarget both inbound
          // mutation authority and close/release bookkeeping before the old
          // wrapper is disposed.
          mc = next;
          ws.data.mc = next;
          if (!historyDone) {
            historyBootstrapAbort.abort();
            try {
              ws.close(1012, 'session ownership changed during attach');
            } catch {
              /* already closed */
            }
            return;
          }
          ws.data.sessionOptionsAbort?.abort();
          ws.data.sessionOptionsAbort = undefined;
        };
        ws.data.client = client;
        mc.addClient(client); // subscribe BEFORE the snapshot so nothing in the gap is dropped
        // Capture the in-flight streamed text NOW (atomic with addClient — no await between), so a
        // client joining mid-turn isn't missing what was streamed before it attached (history's
        // in-flight part is empty). queue captures everything after addClient → no gap, no double.
        const liveSnapshot = mc.liveSnapshot();
        const replayedPending = new Set(liveSnapshot.map(pendingReplayKey).filter((key): key is string => Boolean(key)));
        // Received files (broker-injected artifacts) and derived activity overlays are catch-up
        // frames, not cursor history. Keeping them out of the durable prefix prevents long-session
        // reattach from reset:true just because an elapsed/progress card changed or a broker artifact
        // snapshot was replayed. Governing doc: docs/architecture/client-ui.md
        sendRaw({ kind: 'session', info: mc.conn.info });
        const historyCacheScope = historyPageCacheScope(
          tool,
          id,
          artifactMode,
        );
        const historySourceBefore = await readHistorySourceIdentity(mc.conn);
        requireHistoryBootstrapActive();
        const initialLimit = ws.data.historyLimit ?? HISTORY_MAX_MESSAGES;
        let durableHistory: AgentMessage[] = [];
        let derivedHistory: AgentMessage[] = [];
        let delta: {
          messages: AgentMessage[];
          reset: boolean;
          /** Omitted only when the broker has nothing authoritative to say
           *  about this client's position (H1c). */
          cursor?: string;
          gap?: {
            code: string;
            reason?: string;
            message: string;
          };
          truncated?: { shown: number; total: number };
          /** Backward-page boundary after the frame's newest durable
           *  message; only a source that can serve pages issues it. */
          endCursor?: string;
          /** Absolute durable boundary before a capped tail. */
          olderBoundary?: number;
          /** Backward cursor at {@link olderBoundary}. */
          olderCursor?: string;
        } = {
          messages: [],
          reset: true,
          cursor: historyDelta([]).cursor,
          endCursor: historyDelta([]).endCursor,
        };
        let olderCursor: string | undefined;
        let hasEarlier = false;
        let compactDeliveredText: ReadonlyMap<string, number> | undefined;
        let usedCompactAttach = false;
        let replayOverlays = false;
        let nativeHistoryAuthoritative = true;

        // A native random-access capture builds only compact cursor/location
        // metadata, then resolves the requested tail. In particular, the
        // initial Codex attach never calls getHistory() or materializes the
        // complete normalized rollout.
        if (
          historySourceBefore
          && (mc.conn.openHistorySnapshot || typeof mc.conn.captureHistorySnapshot === 'function')
        ) {
          const source = historySourceBefore;
          const acceptCompactAttach = (
            attached: CompactHistoryAttach,
            options: {
              olderCursor?: string;
              endCursor?: string;
              gap?: { code: string; reason?: string; message: string };
            } = {},
          ): void => {
            durableHistory = attached.messages;
            derivedHistory = attached.derivedMessages;
            replayOverlays = true;
            delta = {
              messages: attached.messages,
              reset: attached.reset,
              cursor: attached.cursor,
              ...(options.endCursor ? { endCursor: options.endCursor } : {}),
              ...(options.gap
                ? { gap: options.gap }
                : attached.gap
                  ? {
                      gap: {
                        code: attached.gap.code,
                        reason: attached.gap.reason,
                        message: attached.gap.message,
                      },
                    }
                  : {}),
              ...(attached.truncated
                ? { truncated: attached.truncated }
                : {}),
            };
            olderCursor = options.olderCursor;
            hasEarlier = attached.hasEarlier;
            compactDeliveredText = attached.deliveredText;
          };

          /**
           * The index could not be built or could not answer (H1c).
           *
           * This used to send `reset: true` with NO messages and the cursor of
           * an empty history — an authoritative claim that the session has no
           * history and starts here. The client believed it: it cleared its
           * transcript and then rendered *full replay*, *Start of session*, and
           * *No messages* simultaneously, all three of them false.
           *
           * The honest answers, in order of preference: the newest bounded
           * window the source can still yield, or — when even that is
           * impossible — nothing at all, leaving the client's own window
           * exactly as it was. Neither one ever asserts an empty history or a
           * true session start.
           */
          const applyIndexUnavailable = async (
            kind: 'resource-limit' | 'source-changed',
          ): Promise<void> => {
            usedCompactAttach = true;
            // Terminal only for a measured overflow. A source that moved while
            // it was being indexed is the ordinary condition for an active
            // agent and must stay retriable on this same socket.
            ws.data.historyPagingUnavailableSource =
              kind === 'resource-limit' ? source : undefined;
            const fallback = await readBoundedTailHistoryReplay({
              scope: historyCacheScope,
              source,
              connection: mc.conn,
              artifactMode,
            });
            requireHistoryBootstrapActive();
            if (fallback) {
              const attached = fallback.replay.attach(since, initialLimit, mc.turnInFlight());
              // No `olderCursor`: the window is real, but nothing behind it can
              // be paged, and offering a reload that can only fail is exactly
              // the kind of false affordance this lane removes.
              acceptCompactAttach(attached, {
                gap: {
                  code: kind === 'resource-limit'
                    ? 'HISTORY_PAGE_RESOURCE_LIMIT'
                    : 'HISTORY_PAGE_SOURCE_CHANGED',
                  reason: kind,
                  // Says what this window actually is, including what it could
                  // not read or could not send whole (H1c round 3, finding 5).
                  message: boundedTailGapMessage(kind, fallback),
                },
              });
              return;
            }
            // Nothing usable could be read. Deliberately NOT a replacement, NOT
            // a cursor move, and NOT an empty history: whatever the client
            // already holds stays exactly as it is, and `hasEarlier` keeps the
            // start-of-history marker unreachable.
            durableHistory = [];
            derivedHistory = [];
            delta = {
              messages: [],
              reset: false,
              ...(since ? { cursor: since } : {}),
              gap: {
                code: kind === 'resource-limit'
                  ? 'HISTORY_PAGE_RESOURCE_LIMIT'
                  : 'HISTORY_PAGE_SOURCE_CHANGED',
                reason: kind,
                message: kind === 'resource-limit'
                  ? 'This native history exceeds every bounded reader; no messages could be replayed. Reconnect to retry.'
                  : 'This session changed while its history was being read; no messages could be replayed. Reconnect to retry.',
              },
            };
            olderCursor = undefined;
            hasEarlier = true;
          };

          const built = await buildCurrentHistoryPageCache({
            scope: historyCacheScope,
            source,
            connection: mc.conn,
            artifactMode,
            mc,
          });
          requireHistoryBootstrapActive();
          if (built.kind === 'cache' && built.cache.kind === 'indexed') {
            const attached = await built.cache.loadAttach(
              since,
              initialLimit,
              { artifactMode },
              HISTORY_MAX_DECODED_BYTES,
              deliveredDecodedBytes,
              mc.turnInFlight(),
            );
            requireHistoryBootstrapActive();
            if (!('kind' in attached)) {
              usedCompactAttach = true;
              acceptCompactAttach(attached, {
                olderCursor: attached.olderCursor,
                endCursor: attached.endCursor,
              });
              ws.data.historyPagingUnavailableSource = undefined;
              ws.data.historyPagingUnavailableWithoutIdentity = false;
            } else {
              await applyIndexUnavailable(attached.kind);
            }
          } else if (built.kind !== 'cache') {
            await applyIndexUnavailable(built.kind);
          }
        }

        if (!usedCompactAttach) {
          const historyRead = beginPooledHistoryRead(mc);
          const historyResult = await readNativeHistory(
            mc.conn,
            artifactMode,
            'attach',
            historyBootstrapAbort.signal,
          );
          requireHistoryBootstrapActive();
          if (historyResult.kind === 'unavailable') {
            // The source did not say it was empty. Preserve the client's
            // accepted window and withhold both a replacement cursor and an
            // attach ticket until a later attach can read native history.
            delta = {
              messages: [],
              reset: false,
              gap: {
                code: 'HISTORY_PAGE_SOURCE_CHANGED',
                reason: 'source-changed',
                message: 'Native history is temporarily unavailable. Existing messages were preserved; reconnect to retry.',
              },
            };
            nativeHistoryAuthoritative = false;
            hasEarlier = true;
          } else {
            const historySourceAfter = await readHistorySourceIdentity(mc.conn);
            requireHistoryBootstrapActive();
            const history = historyResult.messages;
            mc.observeHistory(history);
            // Cursor + capping run over the RAW history: oversized diffs are
            // stashed on EGRESS only, so unsent diffs are never hashed-to-blob.
            // The trailing pending/running projections replay after the frame with the overlays
            // (see cursorDurableHistory): a cursor over them would diverge on the next read.
            ({ durable: durableHistory, derived: derivedHistory } = cursorDurableHistory(history));
            // While a turn runs the frame ends at the running-turn hold, and the rows the turn may
            // still rewrite follow it with the derived rows (see holdRunningTurn), so no boundary it
            // names is over a row that changes when the turn goes on.
            const { framed, held } = mc.turnInFlight()
              ? holdRunningTurn(durableHistory, since)
              : { framed: durableHistory, held: [] as AgentMessage[] };
            if (held.length > 0) derivedHistory = [...held, ...derivedHistory];
            delta = capHistoryDelta(
              historyDelta(framed, since),
              initialLimit,
              framed.length,
              HISTORY_MAX_DECODED_BYTES,
              { history: framed, measure: deliveredDecodedBytes },
            );
            requireHistoryBootstrapActive();
            // `endCursor` is named only where paging can serve it, so that is
            // decided for every frame, not only a capped one: an incremental
            // reconnect of a history too large to page must not hand the client
            // an end boundary it will release rows against. Only a capped frame
            // also seeds the cache for the snapshot it was cut from.
            const paging = seedHistoryPageCache({
              scope: historyCacheScope,
              sourceBefore: historySourceBefore,
              sourceAfter: historySourceAfter,
              history: durableHistory,
              seed: delta.truncated !== undefined,
              fingerprint: delta.cursor,
              read: historyRead,
            });
            ws.data.historyPagingUnavailableSource =
              paging === 'resource-limit'
                && sameHistorySourceRevision(
                  historySourceBefore,
                  historySourceAfter,
                )
                ? historySourceAfter
                : undefined;
            ws.data.historyPagingUnavailableWithoutIdentity =
              paging === 'unversioned';
            if (paging !== 'seeded' && paging !== 'fits') {
              const { endCursor: _unservable, ...withoutEnd } = delta;
              delta = withoutEnd;
            }
            if (delta.truncated) {
              olderCursor = delta.olderCursor;
              hasEarlier = true;
            }
          }
        } else {
          requireHistoryBootstrapActive();
          mc.observeHistory(durableHistory);
        }
        requireHistoryBootstrapActive();
        const artifactSnapshot = mc.artifactSnapshot();
        // A frame with no cursor delivered nothing and moved nothing, so there
        // is no delivery position to receipt (H1c).
        if (nativeHistoryAuthoritative && delta.cursor !== undefined) {
          requireHistoryBootstrapActive();
          protocolJournal.issueTicket({
            identity: ws.data.identity,
            tool,
            sessionId: id,
          }, delta.cursor);
        }
        requireHistoryBootstrapActive();
        sendRaw({
          kind: 'history',
          messages: delta.messages,
          reset: delta.reset,
          ...(delta.cursor !== undefined
            ? { cursor: delta.cursor, attachTicket: delta.cursor }
            : {}),
          ...(delta.gap ? { gap: { code: delta.gap.code, reason: delta.gap.reason, message: delta.gap.message } } : {}),
          ...(delta.truncated ? { truncated: delta.truncated } : {}),
          ...(olderCursor ? { olderCursor } : {}),
          // Revision 28: the backward boundary after this frame's newest
          // durable message. Withheld whenever the frame is not an
          // authoritative, pageable read of the source.
          // Revision 28: the same frames name the capability to refresh and to page newer.
          ...(nativeHistoryAuthoritative
            && delta.cursor !== undefined
            && delta.endCursor
            ? { endCursor: delta.endCursor, newerHistory: true as const }
            : {}),
          ...(hasEarlier ? { hasEarlier: true } : {}),
        });
        // Seed resync reconciliation from a cursor the client has actually accepted. Reads started
        // after replay recording begins cannot serve as a pre-race baseline.
        if (nativeHistoryAuthoritative) mc.acceptResyncHistoryCursor(delta.cursor);
        // Current cards can require a separate RPC. Deliver the transcript first, then
        // replay the cards in their original order while live events are still queued.
        if (replayOverlays && mc.conn.getHistoryOverlays) {
          const overlays = await mc.conn.getHistoryOverlays({ artifactMode }).catch(() => []);
          requireHistoryBootstrapActive();
          derivedHistory = [...derivedHistory, ...overlays];
        }
        // An open request card can be BOTH in the adapter's history (non-durable, so it rides here)
        // and in the live snapshot or `getPending` below. Each goes out once per attach: the live
        // snapshot keeps its own copy, and whatever this sends the pending replay skips.
        for (const m of derivedHistory) {
          const key = pendingReplayKey(m);
          if (key && replayedPending.has(key)) continue;
          if (key) replayedPending.add(key);
          sendRaw({ kind: 'message', seq: 0, message: m });
        }
        for (const m of artifactSnapshot) sendRaw({ kind: 'message', seq: 0, message: m });
        // One logical message can be BOTH persisted in history and still held in the live text
        // accumulator: a final that reached the adapter's saved history before the turn's idle
        // cleared the buffer. Those copies now share one adapter identity, so replaying the live one
        // would restate an already-delivered message as a less complete copy of itself — dropping
        // the `final` marker the turn projection reads. Send it only when it genuinely carries more
        // text than history delivered (a real mid-stream joiner). The live frames queued behind this
        // are NOT reconciled: they arrived after the snapshot, so they are newer state, not a replay
        // of it. (CR4)
        //
        // The map has to represent what the CLIENT holds after this attach, which is not the same
        // thing on both delta shapes. On `reset` it holds exactly what was sent, so reconciling
        // against the raw history would suppress an in-flight block that a small `initialHistory`
        // capped out of the frame. Nothing else delivers it unless older pages are served: then
        // the saved rows before the frame are a page away, and sending them again would put them
        // behind newer rows. On a cursor
        // reconnect (`reset: false`) the frame carries only the tail, but the client already holds the
        // prefix its cursor acknowledges; leaving that prefix out replays the whole live snapshot
        // unreconciled, restating a delivered final without its `final` marker.
        const olderRowsPage = olderCursor !== undefined && delta.endCursor !== undefined;
        const deliveredText = new Map<string, number>(
          compactDeliveredText ?? [],
        );
        for (const m of [...(delta.reset && !olderRowsPage ? [] : durableHistory), ...delta.messages, ...derivedHistory]) {
          const key = liveOverlapKey(m);
          if (key) deliveredText.set(key, Math.max(deliveredText.get(key) ?? 0, liveOverlapTextLength(m)));
        }
        for (const m of liveSnapshot) {
          const key = liveOverlapKey(m);
          const delivered = key === undefined ? undefined : deliveredText.get(key);
          if (delivered !== undefined && liveOverlapTextLength(m) <= delivered) continue;
          sendRaw({ kind: 'message', seq: 0, message: m });
        }
        // Replay any PENDING permission/question request so a client joining an already-blocked session
        // sees the answer/approve box (not just the needs-input badge). The UI dedupes by requestId, so
        // this is idempotent across reattach/resync. Capability-driven (getPending is optional). (Issue G.)
        try {
          const pending = await Promise.resolve(mc.conn.getPending?.() ?? []);
          requireHistoryBootstrapActive();
          for (const m of pending) {
            const key = pendingReplayKey(m);
            if (key && replayedPending.has(key)) continue;
            if (key) replayedPending.add(key);
            sendRaw({ kind: 'message', seq: 0, message: m });
          }
        } catch {
          /* best-effort */
        }
        // Multi-client composer sync: a late joiner starts with the session's shared unsent draft.
        // A versioned client (contract ≥ 3) also receives a CLEAR TOMBSTONE — the empty text with
        // the revision that cleared it. Without that, a device that was offline when another client
        // cleared or sent the draft keeps its older clean local row and redisplays a draft the
        // session no longer has. A legacy client has no revision to compare and would simply have
        // its composer wiped, so it keeps the historical "replay non-empty only" contract.
        const draft = mc.draftSnapshot({
          includeTombstone: (ws.data.compatibility?.client?.revision ?? 0) >= DURABLE_DRAFT_CONTRACT_REVISION,
        });
        requireHistoryBootstrapActive();
        if (draft) sendRaw({ kind: 'draft', ...draft });
        historyDone = true;
        for (const ev of queue) {
          const key = pendingReplayEventKey(ev);
          if (key && replayedPending.has(key)) continue;
          if (key) replayedPending.add(key);
          sendRaw(ev);
        }
        queue.length = 0;
        // Attach is complete: accept prompts, replaying any sent before we were ready (S2),
        // in arrival order via the per-socket send chain.
        ws.data.ready = true;
        const pending = ws.data.pendingInbound ?? [];
        ws.data.pendingInbound = undefined;
        for (const raw of pending) routeInbound(ws, raw);
        const catalogBackend = registry.get(tool);
        // Keep optional native catalog notifications attached after bounded startup retries.
        void refreshSessionOptions(
          mc.conn,
          (options) => sendRaw({ kind: 'options', ...options }),
          {
            signal: sessionOptionsAbort.signal,
            ...(SESSION_OPTIONS_TEST_DELAYS_MS ? { delays: SESSION_OPTIONS_TEST_DELAYS_MS } : {}),
            ...(catalogBackend?.watchSessionCatalog ? {
              watchChanges: (notify: () => void) => catalogBackend!.watchSessionCatalog!(id, notify),
            } : {}),
            sendCommands: (commands) => sendRaw({ kind: 'commands', commands }),
          },
        ).finally(() => {
          if (ws.data.sessionOptionsAbort === sessionOptionsAbort) {
            ws.data.sessionOptionsAbort = undefined;
          }
        });
      } catch (err) {
        if (err instanceof HistoryBootstrapCancelled) return;
        sendRaw({ kind: 'error', message: `attach failed: ${String(err)}` });
        if (ws.data.mc && ws.data.client) ws.data.mc.removeClient(ws.data.client);
        if (ws.data.mc) hub.releaseAttached(tool, id, mode, ws.data.mc);
        else hub.release(tool, id, mode);
        try {
          ws.close();
        } catch {
          /* already closed */
        }
      }
    },
    message(ws, raw) {
      if (ws.data.connectionCheck) { ws.close(1008, 'Read-only connection check'); return; }
      if (!socketPrincipalActive(ws)) {
        ws.close(4401, 'peer credential revoked');
        return;
      }
      // A prompt may arrive on the same tick as open() before attach finished; buffer it
      // rather than silently dropping it (the first-prompt-lost cold-attach bug, S2).
      if (!ws.data.ready) {
        (ws.data.pendingInbound ??= []).push(String(raw));
        return;
      }
      routeInbound(ws, String(raw));
    },
    close(ws) {
      if (ws.data.connectionCheck) return;
      unregisterPeerSocket(ws);
      ws.data.historyBootstrapAbort?.abort();
      ws.data.historyBootstrapAbort = undefined;
      ws.data.sessionOptionsAbort?.abort();
      ws.data.sessionOptionsAbort = undefined;
      ws.data.pendingInbound = undefined;
      const { mc, client, tool, id, mode } = ws.data;
      if (mc && client) mc.removeClient(client);
      if (mc) hub.releaseAttached(tool, id, mode, mc);
      else hub.release(tool, id, mode);
    },
  },
});

// R2 rule 18 whatever ended the previous process: a transcript export it delivered is removed now,
// with its file, before this process answers anything — this runs synchronously in the turn the
// listener bound in, and a second process that lost the bind to a live broker never gets here. The
// store already refuses to serve another process's exports, so a sweep that cannot be persisted
// still never serves one; the next artifact write retries the removal.
try {
  const swept = artifactStore.sweepStaleExportAttachments();
  if (swept > 0) console.log(`${LOG_PREFIX} removed ${swept} transcript export(s) left by a previous broker process`);
} catch (error) {
  console.warn(`${LOG_PREFIX} could not remove transcript exports left by a previous broker process: ${error instanceof Error ? error.message : String(error)}`);
}
// The same for an export the previous process was still running: its working directory holds the
// native, unredacted transcript. That directory is in this broker's own state home, never the shared
// system temp directory, so nothing another broker on the host is exporting can be in it.
try {
  const abandoned = sweepTranscriptExportWorkRoot(TRANSCRIPT_EXPORT_WORK_ROOT);
  if (abandoned > 0) console.log(`${LOG_PREFIX} removed ${abandoned} unfinished transcript export(s) left by a previous broker process`);
} catch (error) {
  console.warn(`${LOG_PREFIX} could not remove unfinished transcript exports left by a previous broker process: ${error instanceof Error ? error.message : String(error)}`);
}

console.log(`${LOG_PREFIX} broker on http://${server.hostname}:${server.port}  (machine: ${MACHINE})`);
console.log(`${LOG_PREFIX} adapters: ${registry.list().map((b) => b.id).join(', ')}`);
void startClaudeModSocket();
if (!TOKEN) {
  console.warn(
    `${LOG_PREFIX} SECURITY WARNING: this source-development broker has no application credential; `
    + 'protected HTTP and WebSocket routes are open. Keep it on loopback only and do not expose it through '
    + 'a proxy, tunnel, VPN, mesh, or port forward.',
  );
}

// D20: bring up a broker-owned `opencode serve` so OpenCode is sync-by-default. Best-effort and
// non-fatal — skips cleanly when a serve is already running, the binary is absent, the URL is remote,
// or COSYNCING_OPENCODE_NO_AUTOSERVE=1. The child is torn down on broker exit.
void brokerUpdateChecker.inspect({ refresh: true }).catch(() => undefined);
const brokerUpdateTimer = setInterval(() => {
  void brokerUpdateChecker.inspect({ refresh: true }).catch(() => undefined);
}, BROKER_UPDATE_CHECK_INTERVAL_MS);
brokerUpdateTimer.unref?.();

// A broker that came back up in the middle of an update reports what actually happened: the
// journal says what was pinned, and the version this process answers with says whether the
// replacement landed. It is not asked to remember its own replacement, and a job it cannot settle
// stays on the record for the Updates screen to show rather than being tidied away here.
try {
  reconcileInterruptedUpdates(updateManagement.dependencies);
} catch {
  // A journal this build cannot interpret is surfaced by the update routes as needs-attention.
  // Silently repairing it is how a rollback turns a recoverable record into a corrupted one.
}

// Test hook (source runs only): a sub-10 s poll lets e2e watch the automatic restart gate open.
const runtimeUpdateTestPollMs = BUILD_INFO.packaged ? 0 : envNumber('COSYNCING_TEST_RUNTIME_UPDATE_POLL_MS', 0);
const runtimeUpdatePollMs = runtimeUpdateTestPollMs > 0
  ? runtimeUpdateTestPollMs
  : Math.max(10_000, Number(process.env.COSYNCING_RUNTIME_UPDATE_POLL_MS ?? 60_000) || 60_000);
let runtimeUpdateTimer: ReturnType<typeof setInterval> | undefined;
const managedOpencodeStartup = ensureManagedOpencodeServe(() => !shuttingDown);
// External agent hosts (`kimi web`, `dsh web`): processes that exist with or
// without this broker. Every adapter is asked the same way — no tool-name branch
// — and an adapter that declares no external host answers 'not-applicable'.
//
// Default OFF per agent, so this is inert until an operator authorizes it. Even
// authorized, it only ever CREATES a host: anything already serving is
// classified and left exactly as it was found, because the one thing this must
// never do is disturb a host the user is running themselves.
const managedHostEffects = defaultManagedHostEffects();
const managedHostOwners = managedHostStore();
const managedHostStartup = Promise.allSettled(registry.list().map(async (backend) => {
  if (shuttingDown) return;
  const outcome = await ensureManagedHost(backend, managedHostEffects, managedHostOwners);
  if (outcome.action === 'not-applicable' || outcome.action === 'not-authorized') {
    // Nothing was attempted, so there is no failure to record and none to clear.
  } else if (outcome.action === 'start-failed') {
    // Persisted through the sanitizing journal rather than logged raw: this is
    // native output from another program, and it reaches an operator's disk.
    recordManagedRuntimeFailure({
      agent: backend.id, detailCode: outcome.detailCode, capturedOutput: outcome.capturedOutput,
    });
  } else {
    clearManagedRuntimeFailure(backend.id);
  }
  // What to SAY is decided next to the outcome type rather than here, so a
  // variant added to that union cannot reach an operator as silence — which is
  // exactly how `preserved-predecessor` went unreported.
  for (const line of managedHostStartupReport(backend.id, outcome)) {
    if (line.level === 'warn') console.warn(`${LOG_PREFIX} ${line.message}`);
    else console.log(`${LOG_PREFIX} ${line.message}`);
  }
})).catch(() => undefined);
/**
 * Supervision, which is the difference between "the broker can start a host" and
 * "the host is running".
 *
 * A managed host that dies at 3am is otherwise gone until someone restarts the
 * broker. Each tick asks the adapter's own readiness probe first, so a healthy
 * host costs one probe and nothing else, and only two PROVEN states lead to a
 * restart — see `recoverManagedHost`. Ticks never overlap: a slow probe delays
 * the next tick instead of stacking a second one on top of it.
 */
/** Agents already told about, so the give-up notice is said once rather than once per tick. */
const announcedRestartGiveUp = new Set<string>();
/** Agents whose host is running but unusable by us, told once rather than once per tick. */
const announcedReadinessBlock = new Set<string>();
const managedHostSupervisor = new ManagedHostSupervisor({
  backends: () => registry.list(),
  effects: managedHostEffects,
  store: managedHostOwners,
  ledger: managedHostRestartLedger(),
  stopping: () => shuttingDown,
  onOutcome: (agent, outcome) => {
    if (outcome.action === 'recovered') {
      // Said only when a host is SERVING again — see `restart`. The journal is
      // cleared for the same reason the startup path clears it: a runtime that
      // came back must not leave doctor reporting a failure that is over.
      console.log(`${LOG_PREFIX} restarted the managed ${agent} host after it stopped serving`);
      clearManagedRuntimeFailure(agent);
      // Recovered, so a future give-up is news again rather than a repeat.
      announcedRestartGiveUp.delete(agent);
    } else if (outcome.action === 'recovery-failed') {
      // The case that used to print the success line above. It is a warning AND
      // a durable record: nobody is reading the journal at 3am, so the only
      // thing still true in the morning is what doctor can read off disk.
      // `already-serving` reaching HERE means the address answered but what is
      // on it is not provably ours, so the verdict — not the action — is the
      // fact worth journalling: "another process holds this address" and "the
      // restart spawned nothing" need different answers from an operator.
      // The discriminant is read inline rather than through the boolean below,
      // because narrowing does not survive the indirection.
      const detailCode = outcome.outcome.action === 'start-failed'
        ? outcome.outcome.detailCode
        : outcome.outcome.action === 'already-serving'
          ? `host-recovery-address-${outcome.outcome.verdict}`
          : `host-recovery-${outcome.outcome.action}`;
      const addressHeldByStranger = outcome.outcome.action === 'already-serving';
      // The wording splits because the two failures are not the same fact. A
      // stranger holding the address IS serving — saying it is not would send
      // the operator looking for a process that is running fine — it simply is
      // not one this broker may manage. Everything else genuinely ended with no
      // host on the address.
      console.warn(addressHeldByStranger
        ? `${LOG_PREFIX} the configured ${agent} address is serving, but its process is not proven to be managed by ${PRODUCT_IDENTITY.productName} (${detailCode}) — run \`${PRODUCT_IDENTITY.primaryBinary} doctor\``
        : `${LOG_PREFIX} the managed ${agent} host is not serving and the restart did not bring it back (${detailCode}) — run \`${PRODUCT_IDENTITY.primaryBinary} doctor\``);
      recordManagedRuntimeFailure({
        agent,
        detailCode,
        ...(outcome.outcome.action === 'start-failed'
          ? { capturedOutput: outcome.outcome.capturedOutput }
          : {}),
      });
    } else if (outcome.action === 'blocked') {
      // The adapter says the host is fine and cosyncing is not, so recovery
      // stopped before signalling anything. This is the one supervision outcome
      // where the correct action is NO action, which makes it the easiest one to
      // lose: a healthy host sitting unauthenticated for three days produces no
      // log line and no journal entry at all, and the operator's only clue is
      // that the sessions stopped appearing. So it is said once, and journalled
      // durably, with the remedy in the sentence rather than implied by a code.
      if (!announcedReadinessBlock.has(agent)) {
        announcedReadinessBlock.add(agent);
        console.warn(`${LOG_PREFIX} left the managed ${agent} host running: ${outcome.detail}`);
      }
      recordManagedRuntimeFailure({
        agent,
        detailCode: `host-readiness-${outcome.remedy}`,
      });
    } else if (outcome.action === 'healthy' && announcedReadinessBlock.delete(agent)) {
      // Recovered, so the next block is news again -- and the durable record an
      // earlier one wrote is false now, so it goes.
      clearManagedRuntimeFailure(agent);
    } else if (outcome.action === 'declined' && outcome.reason === 'budget-exhausted') {
      // Once per agent, not once per tick. The supervisor keeps declining for as long as the broker runs,
      // and repeating this every interval buried every other line in the log with a fact that had not
      // changed since the first time it was true. The durable record written when the recovery actually
      // failed is what an operator reads later; this line only has to say it stopped trying.
      if (!announcedRestartGiveUp.has(agent)) {
        announcedRestartGiveUp.add(agent);
        console.warn(`${LOG_PREFIX} the managed ${agent} host keeps failing to stay up; not restarting it again — run \`cosyncing doctor\``);
      }
    } else if (outcome.action === 'declined' && outcome.reason === 'not-launchable') {
      // An agent that is not installed has no host to manage, which is a configuration fact rather than
      // a runtime failure. Say nothing each tick, and clear any record an earlier build wrote, so doctor
      // stops reporting a failure for software that was never here.
      clearManagedRuntimeFailure(agent);
    }
  },
  onError: (agent, error) => {
    console.error(`${LOG_PREFIX} managed ${agent} host supervision failed: ${String(error)}`);
  },
});
// Test hook (source/dev only, never a packaged build): supervise sooner than the 60 s default.
const managedHostSupervisionTestMs = BUILD_INFO.packaged ? 0 : Number(process.env.COSYNCING_TEST_MANAGED_HOST_SUPERVISION_MS);
const managedHostSupervision = setInterval(() => {
  // Startup has to finish first, or the supervisor races the very start it is
  // supposed to be supervising. `tick()` is synchronous and self-guarding, so
  // this cannot queue ticks behind a slow one.
  void managedHostStartup.then(() => managedHostSupervisor.tick());
}, Number.isFinite(managedHostSupervisionTestMs) && managedHostSupervisionTestMs >= 100
  ? managedHostSupervisionTestMs
  : MANAGED_HOST_SUPERVISION_INTERVAL_MS);
managedHostSupervision.unref?.();

const runtimeStartup = (async () => {
  await managedOpencodeStartup;
  if (shuttingDown) return;
  // A broker start/restart is also a freshness checkpoint. Codex updates automatically only when the
  // selected Codex update policy accepts native loaded-thread activity; OpenCode's newly broker-owned
  // serve already uses the current binary. Unsafe drift remains pending indefinitely for manual recovery.
  await runtimeUpdates.refreshAll({ autoRestart: true });
  if (shuttingDown) return;
  runtimeUpdateTimer = setInterval(() => {
    void runtimeUpdates.refreshAll({ autoRestart: true }).catch((error) => {
      console.error(`${LOG_PREFIX} runtime-update probe failed: ${String(error)}`);
    });
  }, runtimeUpdatePollMs);
  runtimeUpdateTimer.unref?.();
})().catch((error) => console.error(`${LOG_PREFIX} runtime-update startup check failed: ${String(error)}`));
// issues-part2: a config edit (new provider/model) must not need a manual serve restart — the managed
// serve reloads by restarting itself when ~/.config/opencode/opencode.json(c) is newer than the process.
// C5 guardrail: defer that restart while a turn is in flight (isBusy) so a config edit never interrupts
// an active turn. The liveness signal is read generically off the backend capability (no tool-name
// branch); registry.get('opencode') is the owner of THIS serve, so wiring it here is serve-specific plumbing.
// Test hook (source/dev only, never a packaged build): poll the config sooner than the 20 s default.
const OPENCODE_CONFIG_WATCH_TEST_MS = BUILD_INFO.packaged ? 0 : Number(process.env.COSYNCING_TEST_OPENCODE_CONFIG_WATCH_MS);
startOpencodeConfigWatch({
  ...(Number.isFinite(OPENCODE_CONFIG_WATCH_TEST_MS) && OPENCODE_CONFIG_WATCH_TEST_MS >= 50 ? { intervalMs: OPENCODE_CONFIG_WATCH_TEST_MS } : {}),
  shouldContinue: () => !shuttingDown,
  isBusy: () => {
    const b = registry.get('opencode');
    return typeof b?.anySessionBusy === 'function' ? b.anySessionBusy() : false;
  },
});

let resolveClosed!: () => void;
const closed = new Promise<void>((resolveClosedPromise) => {
  resolveClosed = resolveClosedPromise;
});
let shutdownPromise: Promise<void> | undefined;

async function shutdownBroker(reason = 'requested'): Promise<void> {
  if (reason !== 'restart' && !reason.endsWith('-restart')) replacementCancelled = true;
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  shutdownPromise = (async () => {
    console.log(`[${PRODUCT_IDENTITY.productName}] broker shutdown (${reason})`);
    try {
      server?.stop(true);
    } catch (error) {
      console.warn(`[${PRODUCT_IDENTITY.productName}] listener shutdown failed: ${String(error)}`);
    }

    try {
      claudeModService.close();
    } catch (error) {
      console.warn(`[${PRODUCT_IDENTITY.productName}] claude-mod socket shutdown failed: ${String(error)}`);
    }

    await storageManagement.close();
    artifactStore.closeStorage();
    stopOpencodeConfigWatch();
    if (relaunchTimer) clearTimeout(relaunchTimer);
    relaunchTimer = undefined;
    if (runtimeUpdateTimer) clearInterval(runtimeUpdateTimer);
    clearInterval(brokerUpdateTimer);
    clearInterval(managedHostSupervision);
    clearInterval(brokerHealthCapacityTimer);
    clearInterval(brokerHealthCanaryTimer);
    clearInterval(brokerHealthDiagnosticsTimer);
    clearInterval(tokdashQuotaTimer);
    clearInterval(piBridgeSweepTimer);
    clearInterval(uploadGcTimer);
    clearTimeout(startupSweepTimer);
    clearTimeout(rosterRefreshTimer);
    rosterPollClients.clear();
    for (const timer of scheduledConnectionReleaseTimers) clearInterval(timer);
    scheduledConnectionReleaseTimers.clear();
    for (const unsubscribe of sessionInfoWatchers) {
      if (typeof unsubscribe !== 'function') continue;
      try {
        unsubscribe();
      } catch (error) {
        console.warn(`${LOG_PREFIX} session watcher shutdown failed: ${String(error)}`);
      }
    }

    for (const [name, stop] of [
      ['attention scheduler', () => attentionScheduler.stop()],
      ['test clock', () => attentionClock.stop()],
      ['schedule runner', () => scheduleRunner.stop()],
      ['wake coalescer', () => wakeCoalescer.stop()],
    ] as const) {
      try {
        stop();
      } catch (error) {
        console.warn(`${LOG_PREFIX} ${name} shutdown failed: ${String(error)}`);
      }
    }

    await Promise.allSettled([
      hub.dispose(),
      stopManagedOpencodeServe(),
      stopCodexDaemonEnsureProcess(),
      // Reap only what this broker started. `releaseManagedHost` refuses to
      // signal anything it cannot prove ownership of, so calling it for every
      // agent is safe even on a machine full of hosts the operator runs.
      // Awaited via the startup promise AND the in-flight supervision tick, so
      // neither a host mid-launch nor one mid-RECOVERY is left behind by a
      // shutdown that raced it. Both are settle-only (`allSettled` inside,
      // `.catch` on the startup promise), so a failure in either cannot skip the
      // release pass that follows.
      managedHostStartup
        .then(() => managedHostSupervisor.settled())
        .then(() => Promise.allSettled(registry.list().map(async (backend) => {
        const outcome = await releaseManagedHost(backend, managedHostEffects, managedHostOwners);
        if (outcome.action === 'stopped') {
          console.log(`${LOG_PREFIX} stopped the managed ${backend.id} host (pid ${outcome.pid})`);
        }
      }))),
    ]);
    // After the Hub closed its connections: whatever capability is left is retired with its directory.
    sessionOutbox.dispose();

    try {
      attentionService.dispose();
    } catch (error) {
      console.warn(`${LOG_PREFIX} attention store shutdown failed: ${String(error)}`);
    }
    try {
      brokerHealth.dispose();
    } catch (error) {
      console.warn(`${LOG_PREFIX} health monitor shutdown failed: ${String(error)}`);
    }
    cleanupTransientArtifactsSync();
  })().finally(resolveClosed);
  return shutdownPromise;
}

if (!server) throw new Error('broker listener did not start');
return { server, closed, shutdown: shutdownBroker };
}
