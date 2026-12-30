/**
 * Read-only Tokdash subscription-quota boundary and low-quota transition evaluator.
 *
 * This module deliberately owns no settings, routes, timers, or attention delivery. Callers inject
 * cosyncing's separate opt-in and decide how often to read Tokdash. Provider refresh and consent
 * mutations remain Tokdash-owned.
 */
import { lstatSync } from 'node:fs';
import { isIPv4, isIPv6 } from 'node:net';
import { join } from 'node:path';
import type { SetupDiagnosisContext } from '@cosyncing/adapter-api';

export interface TokdashQuotaBucket {
  account: string;
  bucket: string;
  bucket_label: string;
  used_percent: number | null;
  remaining_percent: number | null;
  resets_at: number | null;
  captured_at: number;
  source: string;
  status: string;
}

/** One reset credit: a single, one-off reset of a subscription's usage windows. */
export interface TokdashResetCredit {
  id: string | null;
  title: string | null;
  /** Epoch seconds, or null when the credit names no readable expiry. */
  expires_at: number | null;
}

/**
 * The reset credits a subscription holds, as Tokdash's quota cards show them: Codex's since Tokdash 1.0,
 * Claude Code's limit resets since 2.6.3. Present only on a provider whose Tokdash payload carries them.
 */
export interface TokdashResetCredits {
  available_count: number;
  credits: TokdashResetCredit[];
}

export interface TokdashQuotaProvider {
  provider: string;
  network_enabled: boolean;
  buckets: TokdashQuotaBucket[];
  status: string;
  status_detail: string | null;
  status_at: number | null;
  updated_at: number | null;
  sources: string[];
  estimated: boolean;
  reset_credits?: TokdashResetCredits;
}

export interface TokdashQuotaState {
  providers: Record<string, TokdashQuotaProvider>;
  enabled: boolean;
  timestamp: number;
}

export interface TokdashQuotaFetchOptions {
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface TokdashQuotaWarningIdentity {
  provider: string;
  account: string;
  bucket: string;
  resetsAt: number | null;
}

export interface TokdashQuotaWarning {
  id: string;
  provider: string;
  account: string;
  bucket: string;
  bucketLabel: string;
  remainingPercent: number;
  resetsAt: number | null;
  capturedAt: number;
  source: string;
  estimated: boolean;
}

export interface TokdashQuotaLifecycle {
  opened: TokdashQuotaWarning[];
  active: TokdashQuotaWarning[];
  resolved: TokdashQuotaWarning[];
}

export interface TokdashQuotaEvaluationOptions {
  optedIn: boolean;
}

const DEFAULT_TIMEOUT_MS = 2_500;
const MAX_TIMEOUT_MS = 10_000;
const LOW_QUOTA_REMAINING_PERCENT = 25;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(path: string, expected: string): never {
  throw new Error(`Invalid Tokdash quota response: ${path} must be ${expected}`);
}

function stringField(value: unknown, path: string): string {
  if (typeof value !== 'string') invalid(path, 'a string');
  return value;
}

function booleanField(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') invalid(path, 'a boolean');
  return value;
}

function finiteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(path, 'a finite number');
  return value;
}

function nullableNumber(value: unknown, path: string): number | null {
  return value === null ? null : finiteNumber(value, path);
}

function nullableString(value: unknown, path: string): string | null {
  return value === null ? null : stringField(value, path);
}

function percent(value: unknown, path: string): number | null {
  const parsed = nullableNumber(value, path);
  if (parsed !== null && (parsed < 0 || parsed > 100)) invalid(path, 'between 0 and 100');
  return parsed;
}

function parseBucket(value: unknown, path: string): TokdashQuotaBucket {
  if (!isRecord(value)) invalid(path, 'an object');
  return {
    account: stringField(value.account, `${path}.account`),
    bucket: stringField(value.bucket, `${path}.bucket`),
    bucket_label: stringField(value.bucket_label, `${path}.bucket_label`),
    used_percent: percent(value.used_percent, `${path}.used_percent`),
    remaining_percent: percent(value.remaining_percent, `${path}.remaining_percent`),
    resets_at: nullableNumber(value.resets_at, `${path}.resets_at`),
    captured_at: finiteNumber(value.captured_at, `${path}.captured_at`),
    source: stringField(value.source, `${path}.source`),
    status: stringField(value.status, `${path}.status`),
  };
}

/**
 * An expiry in epoch seconds. Tokdash forwards two shapes: Codex credits carry an ISO 8601 string and Claude
 * limit resets carry epoch seconds.
 */
function expiryEpochSeconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Epoch seconds stay under 1e11 until the year 5138; anything larger is milliseconds.
    return Math.floor(value >= 1e11 ? value / 1000 : value);
  }
  if (typeof value === 'string' && value) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
  }
  return null;
}

function optionalText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * A provider's reset credits, or undefined when the block is absent or has no usable count.
 *
 * Unlike the windows, this block is read leniently. It is an optional extra beside the windows that quota
 * warnings depend on, and Tokdash's companion contract says one malformed credit must never fail the whole
 * quota read: a credit whose expiry cannot be read keeps a null expiry, and an entry that is not a credit
 * is dropped. Only what a client shows is kept; Tokdash's dashboard-only keys are not forwarded.
 */
function parseResetCredits(value: unknown): TokdashResetCredits | undefined {
  if (!isRecord(value)) return undefined;
  const count = value.available_count;
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) return undefined;
  const credits = Array.isArray(value.credits) ? value.credits.filter(isRecord) : [];
  return {
    available_count: Math.floor(count),
    credits: credits.map((credit) => ({
      id: optionalText(credit.id),
      title: optionalText(credit.title),
      expires_at: expiryEpochSeconds(credit.expires_at),
    })),
  };
}

function parseProvider(value: unknown, path: string): TokdashQuotaProvider {
  if (!isRecord(value)) invalid(path, 'an object');
  if (!Array.isArray(value.buckets)) invalid(`${path}.buckets`, 'an array');
  if (!Array.isArray(value.sources)) invalid(`${path}.sources`, 'an array');
  const resetCredits = parseResetCredits(value.reset_credits);
  return {
    provider: stringField(value.provider, `${path}.provider`),
    network_enabled: booleanField(value.network_enabled, `${path}.network_enabled`),
    buckets: value.buckets.map((entry, index) => parseBucket(entry, `${path}.buckets[${index}]`)),
    status: stringField(value.status, `${path}.status`),
    status_detail: nullableString(value.status_detail, `${path}.status_detail`),
    status_at: nullableNumber(value.status_at, `${path}.status_at`),
    updated_at: nullableNumber(value.updated_at, `${path}.updated_at`),
    sources: value.sources.map((entry, index) => stringField(entry, `${path}.sources[${index}]`)),
    estimated: booleanField(value.estimated, `${path}.estimated`),
    ...(resetCredits ? { reset_credits: resetCredits } : {}),
  };
}

export function parseTokdashQuotaState(value: unknown): TokdashQuotaState {
  if (!isRecord(value)) invalid('root', 'an object');
  if (!isRecord(value.providers)) invalid('providers', 'an object');
  const providers: Record<string, TokdashQuotaProvider> = {};
  for (const [providerId, providerValue] of Object.entries(value.providers)) {
    providers[providerId] = parseProvider(providerValue, `providers.${providerId}`);
  }
  return {
    providers,
    enabled: booleanField(value.enabled, 'enabled'),
    timestamp: finiteNumber(value.timestamp, 'timestamp'),
  };
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host === '::1' || host === '[::1]') return true;
  const octets = host.split('.');
  return octets.length === 4 && octets[0] === '127' && octets.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const value = Number(part);
    return value >= 0 && value <= 255;
  });
}

/** Where a local Tokdash listens by default, and what `COSYNCING_TOKDASH_URL` overrides. */
export const TOKDASH_DEFAULT_BASE_URL = 'http://127.0.0.1:55423';

/**
 * One resolution of `COSYNCING_TOKDASH_URL`, for every surface that names, probes, provisions, or polls a
 * Tokdash.
 *
 * There used to be three answers to this one question: setup normalized the override and silently fell back
 * to the default when it would not parse, the runtime used the raw string with nothing but a trailing slash
 * stripped, and the wizard's copy named the default whatever either of them had decided. That is how an
 * override ends up provisioning one endpoint and polling another, and how an invalid one is quietly ignored
 * by half the process and used by the other half. Every caller resolves through here instead.
 */
export interface TokdashEndpoint {
  /** The URL every surface must use. Normalized, loopback, no trailing slash. */
  baseUrl: string;
  /** True when {@link baseUrl} is Tokdash's own default endpoint. */
  isDefault: boolean;
  /** Present only for an endpoint discovered from a local installation. */
  installMtimeMs?: number;
  /**
   * Why an override was refused. Present so the refusal is reported
   * rather than inferred — every caller says so in its own voice instead of dropping it.
   *
   * A REASON, never the value. A refused override is operator-supplied text that can carry a credential
   * (`http://user:secret@127.0.0.1:55423` is refused for exactly that, and used to be echoed into the broker
   * log and the wizard verbatim), and one that does not parse cannot be structurally stripped at all. The
   * fail-closed rule the runtime-failure journal already applies to captured output — emit only what is
   * provably safe, replace the rest — leaves this field as the whole safe part: the raw value is not
   * retained anywhere, so no surface can print it by accident.
   */
  rejected?: TokdashEndpointRejection;
}

/** The closed vocabulary of refusals. A code cannot interpolate the value the way an error string can. */
export type TokdashEndpointRejection = 'unparseable' | 'not-http' | 'not-loopback' | 'credentials';

/** The English phrase for a refusal, for machine-facing surfaces (the broker log, `setup --yes`). */
export function tokdashRejectionReason(rejection: TokdashEndpointRejection): string {
  return {
    unparseable: 'it is not a valid URL',
    'not-http': 'Tokdash serves http(s) only',
    'not-loopback': 'it does not point at localhost',
    credentials: 'it embeds credentials',
  }[rejection];
}

function tokdashDataDir(context: SetupDiagnosisContext): string {
  return context.env.TOKDASH_DATA_DIR?.trim() || join(context.homeDir, '.tokdash');
}

const TOKDASH_RECORD_LIMIT = 64 * 1024;

function readTokdashRecord(context: SetupDiagnosisContext, path: string): Record<string, unknown> | undefined {
  const file = context.readText(path, TOKDASH_RECORD_LIMIT);
  if (!file.ok) return undefined;
  try {
    const record: unknown = JSON.parse(file.text);
    return isRecord(record) ? record : undefined;
  } catch {
    return undefined;
  }
}

function recordedHost(bind: unknown): string | undefined {
  if (typeof bind !== 'string') return undefined;
  if (bind === '0.0.0.0' || bind.toLowerCase() === 'localhost') return '127.0.0.1';
  if (isIPv4(bind) && bind.startsWith('127.')) return bind;
  const address = bind.startsWith('[') && bind.endsWith(']') ? bind.slice(1, -1) : bind;
  if (!address.includes('%') && isIPv6(address)) {
    const host = new URL(`http://[${address}]`).hostname;
    if (host === '[::]' || host === '[::1]') return '[::1]';
  }
  return undefined;
}

/** An explicit loopback URL wins. Only Tokdash's local listener may be inferred from disk. */
export function resolveTokdashEndpoint(context: SetupDiagnosisContext, previous?: TokdashEndpoint): TokdashEndpoint {
  const raw = context.env.COSYNCING_TOKDASH_URL?.trim();
  const parsed = raw ? parseTokdashBaseUrl(raw) : undefined;
  if (parsed?.ok) return { baseUrl: parsed.baseUrl, isDefault: parsed.baseUrl === TOKDASH_DEFAULT_BASE_URL };
  const fallback: TokdashEndpoint = { baseUrl: TOKDASH_DEFAULT_BASE_URL, isDefault: true };
  if (parsed) fallback.rejected = parsed.rejection;

  const path = join(tokdashDataDir(context), 'install.json');
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return fallback;
  }
  if (!stat.isFile() || stat.size > TOKDASH_RECORD_LIMIT) return fallback;
  if (previous?.installMtimeMs === stat.mtimeMs) return previous;
  const record = readTokdashRecord(context, path);
  if (record?.schema !== 1) return fallback;
  const host = recordedHost(record.bind);
  const port = record.port;
  if (!host || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return fallback;
  const baseUrl = new URL(`http://${host}:${port}`).origin;
  return { ...fallback, baseUrl, isDefault: baseUrl === TOKDASH_DEFAULT_BASE_URL, installMtimeMs: stat.mtimeMs };
}

/** A forwarded default port can belong to a different installation, especially across WSL. */
export async function findRunningTokdash(
  context: SetupDiagnosisContext,
  endpoint: TokdashEndpoint,
): Promise<string | undefined> {
  const primary = await context.fetchJson(`${endpoint.baseUrl}/health`);
  if (primary.status === 'ok' && isRecord(primary.json) && primary.json.service === 'tokdash') return endpoint.baseUrl;
  if (endpoint.isDefault || endpoint.installMtimeMs === undefined) return undefined;

  const other = await context.fetchJson(`${TOKDASH_DEFAULT_BASE_URL}/health`);
  if (other.status !== 'ok' || !isRecord(other.json) || other.json.service !== 'tokdash') return undefined;
  const remoteId = optionalText(other.json.instance_id);
  if (remoteId) {
    const local = readTokdashRecord(context, join(tokdashDataDir(context), 'instance.json'));
    const localId = local?.schema_version === 1 ? optionalText(local.instance_id) : null;
    if (localId && localId !== remoteId) return undefined;
  }
  return TOKDASH_DEFAULT_BASE_URL;
}

/** Recheck on demand. A failed read can discover a move before the next minute. */
export class TokdashReader {
  readonly #context: SetupDiagnosisContext;
  readonly #now: () => number;
  #endpoint?: TokdashEndpoint;
  #checkAt = 0;

  constructor(context: SetupDiagnosisContext, now = Date.now) {
    this.#context = context;
    this.#now = now;
  }

  get endpoint(): TokdashEndpoint {
    if (!this.#endpoint || this.#now() >= this.#checkAt) {
      this.#endpoint = resolveTokdashEndpoint(this.#context, this.#endpoint);
      this.#checkAt = this.#now() + 60_000;
    }
    return this.#endpoint;
  }

  async read<T>(request: (baseUrl: string) => Promise<T>): Promise<T> {
    const endpoint = this.endpoint;
    try {
      return await request(endpoint.baseUrl);
    } catch (error) {
      const current = resolveTokdashEndpoint(this.#context);
      // A missing file during a move must not bypass the identity check at the default port.
      if (current.baseUrl !== endpoint.baseUrl && !current.isDefault) {
        this.#endpoint = current;
        this.#checkAt = this.#now() + 60_000;
        return request(current.baseUrl);
      }
      if (!endpoint.isDefault && endpoint.installMtimeMs !== undefined) {
        const running = await findRunningTokdash(this.#context, endpoint);
        if (running && running !== endpoint.baseUrl) return request(running);
      }
      throw error;
    }
  }
}

/** One parse, returning the refusal as a code. The thrown wrapper below is the same answer for throwing callers. */
function parseTokdashBaseUrl(raw: string):
  { ok: true; baseUrl: string } | { ok: false; rejection: TokdashEndpointRejection } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, rejection: 'unparseable' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, rejection: 'not-http' };
  if (!isLoopbackHostname(parsed.hostname)) return { ok: false, rejection: 'not-loopback' };
  if (parsed.username || parsed.password) return { ok: false, rejection: 'credentials' };
  parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  parsed.search = '';
  parsed.hash = '';
  return { ok: true, baseUrl: parsed.toString().replace(/\/$/, '') };
}

export function normalizeTokdashQuotaBaseUrl(input: unknown, fallback = TOKDASH_DEFAULT_BASE_URL): string {
  const raw = typeof input === 'string' && input.trim() ? input.trim() : fallback;
  const parsed = parseTokdashBaseUrl(raw);
  // The message carries the reason and never the input: this is thrown into HTTP error bodies, and an
  // echoed override is the same leak the endpoint record refuses to hold.
  if (!parsed.ok) throw new Error(`Invalid Tokdash URL: ${tokdashRejectionReason(parsed.rejection)}`);
  return parsed.baseUrl;
}

function quotaEndpoint(baseUrl: string): string {
  return `${baseUrl}/api/quota`;
}

function boundedTimeout(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_TIMEOUT_MS;
  return Math.max(1, Math.min(MAX_TIMEOUT_MS, Math.trunc(value)));
}

export async function fetchTokdashQuota(
  baseInput: unknown,
  options: TokdashQuotaFetchOptions = {},
): Promise<TokdashQuotaState> {
  const baseUrl = normalizeTokdashQuotaBaseUrl(baseInput);
  const timeoutMs = boundedTimeout(options.timeoutMs);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(quotaEndpoint(baseUrl), {
      method: 'GET',
      redirect: 'error',
      headers: { accept: 'application/json' },
      cache: 'no-store',
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`Tokdash quota request timed out after ${timeoutMs}ms`);
    throw new Error(`Tokdash quota request failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) throw new Error(`Tokdash quota request failed with HTTP ${response.status}`);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error('Invalid Tokdash quota response: body must be JSON');
  }
  return parseTokdashQuotaState(body);
}

function trackedWindow(provider: string, bucket: string): boolean {
  if (provider === 'codex') {
    return bucket === '5h' || bucket === '7d' || bucket.endsWith('_5h') || bucket.endsWith('_7d');
  }
  if (provider === 'claude') {
    return bucket === 'session' || bucket === 'weekly_all' || bucket.startsWith('weekly_scoped_');
  }
  return false;
}

function identityPart(value: string): string {
  return encodeURIComponent(value);
}

export function quotaWarningIdentity(identity: TokdashQuotaWarningIdentity): string {
  // Claude reports one reset time a second apart between readings. Taken literally that was two
  // limits, each reading closing one warning and opening the other.
  const resetEpoch = identity.resetsAt === null ? 'none' : String(Math.round(identity.resetsAt / 60) * 60);
  return [identity.provider, identity.account, identity.bucket, resetEpoch].map(identityPart).join(':');
}

function sortWarnings(values: Iterable<TokdashQuotaWarning>): TokdashQuotaWarning[] {
  return [...values].sort((a, b) => a.id.localeCompare(b.id));
}

function eligibleWarnings(state: TokdashQuotaState | undefined, optedIn: boolean): Map<string, TokdashQuotaWarning> {
  const warnings = new Map<string, TokdashQuotaWarning>();
  if (!optedIn || !state?.enabled) return warnings;
  for (const [providerId, provider] of Object.entries(state.providers)) {
    if (provider.status !== 'ok') continue;
    for (const bucket of provider.buckets) {
      if (
        bucket.status !== 'ok' ||
        !trackedWindow(providerId, bucket.bucket) ||
        bucket.remaining_percent === null ||
        bucket.remaining_percent > LOW_QUOTA_REMAINING_PERCENT ||
        // Read before the window reset and not since: what was left then is not what is left now.
        (bucket.resets_at !== null && bucket.resets_at * 1000 <= Date.now())
      ) {
        continue;
      }
      const id = quotaWarningIdentity({
        provider: providerId,
        account: bucket.account,
        bucket: bucket.bucket,
        resetsAt: bucket.resets_at,
      });
      warnings.set(id, {
        id,
        provider: providerId,
        account: bucket.account,
        bucket: bucket.bucket,
        bucketLabel: bucket.bucket_label,
        remainingPercent: bucket.remaining_percent,
        resetsAt: bucket.resets_at,
        capturedAt: bucket.captured_at,
        source: bucket.source,
        estimated: provider.estimated,
      });
    }
  }
  return warnings;
}

export class TokdashQuotaEvaluator {
  readonly #active = new Map<string, TokdashQuotaWarning>();

  evaluate(
    state: TokdashQuotaState | undefined,
    options: TokdashQuotaEvaluationOptions,
  ): TokdashQuotaLifecycle {
    const next = eligibleWarnings(state, options.optedIn);
    const opened = [...next.values()].filter((warning) => !this.#active.has(warning.id));
    const resolved = [...this.#active.values()].filter((warning) => !next.has(warning.id));
    this.#active.clear();
    for (const [id, warning] of next) this.#active.set(id, warning);
    return {
      opened: sortWarnings(opened),
      active: sortWarnings(this.#active.values()),
      resolved: sortWarnings(resolved),
    };
  }
}
