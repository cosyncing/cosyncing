/**
 * Release downloads: how long one may take, and what a failed one tells the person who asked for it.
 *
 * A download used to get 30 seconds in total, body included. A 5 KB manifest fits; a 3.5 MB application
 * on a link that moves 800 bytes a second does not, and neither does an 18.8 MB web client on a healthy
 * link at 140 KB/s. So a download now ends only when nothing arrives for {@link RELEASE_DOWNLOAD_LIMITS}'s
 * stall limit (no headers, or no body bytes, for 60 seconds), or when the whole of it passes the overall
 * cap (15 minutes), which stops a link that trickles a byte a minute.
 *
 * A failure keeps the detail code it always had (`release-download-unavailable` and the rest): `--json`,
 * the app and the update journal see exactly the same values. Beside the code it now carries the host it
 * was fetching and what happened there, so the summary a person reads can say it instead of one sentence
 * for every cause.
 */
import type { SystemProxyFetch } from './system-proxy.ts';

export interface ReleaseDownloadLimits {
  /** Longest wait for the response headers, and between any two pieces of the body. */
  stallMs: number;
  /** Longest the whole download may take, however steadily it arrives. */
  overallMs: number;
  /** Starts a timer and answers how to cancel it. Tests drive a manual clock through it. */
  startTimer?: (fire: () => void, ms: number) => () => void;
}

/** The one rule for every release download: manifests, the application, the web client, desktop and Bun. */
export const RELEASE_DOWNLOAD_LIMITS: Readonly<ReleaseDownloadLimits> = Object.freeze({
  stallMs: 60_000,
  overallMs: 15 * 60_000,
});

/** What happened to one copy. Absent from an attempt whose copy arrived and was refused for another reason. */
export type ReleaseDownloadReason =
  | { kind: 'stalled'; afterMs: number }
  | { kind: 'deadline'; afterMs: number }
  | { kind: 'unreachable'; code?: string }
  | { kind: 'http'; status: number }
  | { kind: 'too-large' }
  | { kind: 'size' }
  | { kind: 'checksum' };

/** The host a summary names for `url`: the one asked, not wherever a redirect then led. */
export function releaseDownloadHost(url: string): string {
  try { return new URL(url).host || url; } catch { return url; }
}

/** One copy that could not be had. `message` is the detail code it has always been. */
export class ReleaseDownloadError extends Error {
  readonly host: string;

  constructor(
    code: string,
    url: string,
    readonly reason: ReleaseDownloadReason,
    /** The system proxy the request went through, as `host:port`, when it used one. */
    readonly systemProxy?: string,
  ) {
    super(code);
    this.host = releaseDownloadHost(url);
  }
}

/** One source tried for a release file, and how it ended. */
export interface ReleaseDownloadAttempt {
  host: string;
  code: string;
  /** Absent when the copy arrived and was refused for what it said (signature, version), not its bytes. */
  reason?: ReleaseDownloadReason;
  systemProxy?: string;
}

/** What `fromReleaseSources` throws when no source answered: every attempt, the last one's code. */
export class ReleaseSourcesError extends Error {
  constructor(readonly attempts: readonly ReleaseDownloadAttempt[], last: Error) {
    super(last.message, { cause: last });
  }
}

export function releaseDownloadAttempt(source: string, error: unknown): ReleaseDownloadAttempt {
  const code = error instanceof Error ? error.message : 'release-download-unavailable';
  if (!(error instanceof ReleaseDownloadError)) return { host: releaseDownloadHost(source), code };
  return { host: error.host, code, reason: error.reason, ...(error.systemProxy ? { systemProxy: error.systemProxy } : {}) };
}

/**
 * The attempts behind a failure, when it is a download that failed on its bytes or its transport; undefined
 * for anything else, whose existing sentence still describes it (a bad signature, a malformed manifest, a
 * refused downgrade). Decided by the LAST attempt, because that is the failure whose code the result keeps.
 */
export function failedDownloadAttempts(error: unknown): readonly ReleaseDownloadAttempt[] | undefined {
  const attempts = error instanceof ReleaseSourcesError ? error.attempts
    : error instanceof ReleaseDownloadError ? [releaseDownloadAttempt('', error)] : undefined;
  return attempts?.at(-1)?.reason ? attempts : undefined;
}

export const RELEASE_DOWNLOAD_PROXY_HINT = 'If this network needs a proxy, set HTTPS_PROXY, or turn on the system '
  + 'proxy on Windows, then run cosy update again.';

/** A failure the network caused, as opposed to a copy that arrived wrong or a refusal from the host. */
function networkFailure(attempt: ReleaseDownloadAttempt): boolean {
  const reason = attempt.reason;
  if (!reason) return false;
  if (reason.kind === 'http') return reason.status >= 500 || reason.status === 429;
  return reason.kind === 'stalled' || reason.kind === 'deadline' || reason.kind === 'unreachable';
}

/**
 * An attempt that says nothing about the route: a source that does not hold the file (HTTP 404 and other
 * refusals) or holds an older release. A copy whose bytes arrived wrong is not neutral: a proxy would not
 * be the fix for it.
 */
function neutralFailure(attempt: ReleaseDownloadAttempt): boolean {
  return !attempt.reason || (attempt.reason.kind === 'http' && !networkFailure(attempt));
}

const counted = (count: number, unit: string): string => `${count} ${unit}${count === 1 ? '' : 's'}`;

/** One attempt as the clause the summary lists. `cli-i18n.ts` parses exactly these shapes. */
function describeAttempt(attempt: ReleaseDownloadAttempt): string {
  const who = attempt.systemProxy ? `${attempt.host}, through the system proxy ${attempt.systemProxy},` : attempt.host;
  const reason = attempt.reason;
  switch (reason?.kind) {
    case 'stalled': return `${who} stopped sending data for ${counted(Math.round(reason.afterMs / 1000), 'second')}`;
    case 'deadline': return `${who} did not finish the download within ${counted(Math.round(reason.afterMs / 60_000), 'minute')}`;
    case 'unreachable': return `${who} could not be reached${reason.code ? ` (${reason.code})` : ''}`;
    case 'http': return `${who} answered HTTP ${reason.status}`;
    case 'too-large': return `${who} sent more data than the release allows`;
    case 'size': return `${who} sent a copy whose size does not match the signed release`;
    case 'checksum': return `${who} sent a copy whose checksum does not match the signed release`;
    case undefined: return `${who} did not provide a usable copy (${attempt.code})`;
  }
}

/**
 * The sentences a failed result says: what could not be downloaded, each place it was tried and why, what
 * stayed as it was, and -- when an attempt failed on the network and none received a wrong copy -- how to
 * route through a proxy. A mirror that answers 404 and a GitHub that stalls still gets the hint.
 *
 * `subject` is what was being fetched ("cosyncing 0.11.0", "The paired web client"); `outcome` is the
 * sentence (or sentences) saying what was left unchanged.
 */
export function releaseDownloadFailureSummary(
  subject: string,
  attempts: readonly ReleaseDownloadAttempt[],
  outcome: string,
): string {
  const hint = attempts.some(networkFailure) && attempts.every((attempt) => networkFailure(attempt) || neutralFailure(attempt))
    ? ` ${RELEASE_DOWNLOAD_PROXY_HINT}` : '';
  return `${subject} could not be downloaded: ${attempts.map(describeAttempt).join('; ')}. ${outcome}${hint}`;
}

/** A system error code worth printing (`ECONNRESET`, `ConnectionRefused`), from the error or its cause. */
function systemErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_]{1,63}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function unreachable(error: unknown): ReleaseDownloadReason {
  const code = systemErrorCode(error);
  return code ? { kind: 'unreachable', code } : { kind: 'unreachable' };
}

const realTimer = (fire: () => void, ms: number): (() => void) => {
  const timer = setTimeout(fire, ms);
  return () => clearTimeout(timer);
};

async function systemProxyOf(fetcher: typeof fetch, url: string): Promise<string | undefined> {
  const routeFor = (fetcher as Partial<SystemProxyFetch>).systemProxyFor;
  if (typeof routeFor !== 'function') return undefined;
  try { return (await routeFor(url))?.display; } catch { return undefined; }
}

export interface ReleaseDownloadOptions {
  fetcher: typeof fetch;
  url: string;
  maximum: number;
  /** The detail codes this download has always failed with. The reason travels beside them. */
  codes: { unavailable: string; tooLarge: string };
  /** The code for a non-2xx answer, where a caller's code has always carried the status. */
  httpCode?: (status: number) => string;
  init?: Omit<NonNullable<Parameters<typeof fetch>[1]>, 'signal'>;
  limits?: ReleaseDownloadLimits;
  /** Checked as soon as the headers arrive; what it throws ends the download unchanged. */
  checkResponse?: (response: Response) => void;
  /** A response without a body fails the download, instead of answering no bytes. */
  bodyRequired?: boolean;
}

/**
 * Fetch `url` into memory, never more than `maximum` bytes, under the stall limit and the overall cap.
 *
 * Each step (the headers, then every read of the body) races the limits rather than trusting the fetch to
 * honour its abort signal, so a body that stops arriving ends on time whatever produced it. The signal is
 * still aborted, which is what actually closes a real connection.
 */
export async function downloadReleaseBytes(options: ReleaseDownloadOptions): Promise<Uint8Array> {
  const { fetcher, url, maximum, codes } = options;
  const limits = options.limits ?? RELEASE_DOWNLOAD_LIMITS;
  const startTimer = limits.startTimer ?? realTimer;
  const systemProxy = await systemProxyOf(fetcher, url);
  const failure = (code: string, reason: ReleaseDownloadReason): ReleaseDownloadError =>
    new ReleaseDownloadError(code, url, reason, systemProxy);

  const controller = new AbortController();
  let finished = false;
  let tripped: ReleaseDownloadError | undefined;
  let stop: (error: ReleaseDownloadError) => void = () => undefined;
  const stopped = new Promise<never>((_resolve, reject) => { stop = reject; });
  stopped.catch(() => undefined);
  const trip = (reason: ReleaseDownloadReason): void => {
    if (finished || tripped) return;
    tripped = failure(codes.unavailable, reason);
    stop(tripped);
    controller.abort();
  };
  const cancelOverall = startTimer(() => trip({ kind: 'deadline', afterMs: limits.overallMs }), limits.overallMs);
  let cancelStall = (): void => undefined;
  const rearm = (): void => {
    cancelStall();
    cancelStall = startTimer(() => trip({ kind: 'stalled', afterMs: limits.stallMs }), limits.stallMs);
  };
  /** Whichever ends first: the step, or a limit. A transport error becomes `unreachable`. */
  const step = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await Promise.race([work(), stopped]);
    } catch (error) {
      throw tripped ?? failure(codes.unavailable, unreachable(error));
    }
  };

  let response: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    rearm();
    response = await step(async () => fetcher(url, { ...options.init, signal: controller.signal }));
    rearm();
    if (!response.ok) {
      throw failure(options.httpCode?.(response.status) ?? codes.unavailable, { kind: 'http', status: response.status });
    }
    options.checkResponse?.(response);
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (Number.isFinite(declared) && declared > maximum) throw failure(codes.tooLarge, { kind: 'too-large' });
    if (!response.body) {
      if (options.bodyRequired) throw failure(codes.unavailable, { kind: 'unreachable' });
      return new Uint8Array();
    }
    const body = response.body.getReader();
    reader = body;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const next = await step(() => body.read());
      if (next.done) break;
      rearm();
      total += next.value.byteLength;
      if (total > maximum) throw failure(codes.tooLarge, { kind: 'too-large' });
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } catch (error) {
    // Nothing more will be read: close the transfer rather than leave it draining in the background.
    controller.abort();
    if (reader) reader.cancel().catch(() => undefined);
    else response?.body?.cancel().catch(() => undefined);
    throw error;
  } finally {
    finished = true;
    cancelStall();
    cancelOverall();
    try { reader?.releaseLock(); } catch { /* a read the cancel ended may still hold it */ }
  }
}
