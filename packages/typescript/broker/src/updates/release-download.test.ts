/** Release download limits and failure reasons, on a manual clock: nothing here waits 60 real seconds. */
import { describe, expect, test } from 'bun:test';
import {
  downloadReleaseBytes, failedDownloadAttempts, RELEASE_DOWNLOAD_LIMITS, RELEASE_DOWNLOAD_PROXY_HINT,
  ReleaseDownloadError, releaseDownloadFailureSummary, ReleaseSourcesError, type ReleaseDownloadAttempt,
  type ReleaseDownloadLimits,
} from './release-download.ts';
import { createSystemProxyFetch } from './system-proxy.ts';

const URL_GITHUB = 'https://github.com/cosyncing/cosyncing/releases/download/broker-v0.11.0/cosyncing-app.js';
const CODES = { unavailable: 'release-download-unavailable', tooLarge: 'release-download-too-large' };
const flush = (): Promise<void> => new Promise((done) => setTimeout(done, 0));

/** Timers that fire only when the test moves the clock. */
function manualClock() {
  let now = 0;
  const timers = new Set<{ due: number; fire: () => void }>();
  return {
    limits: { ...RELEASE_DOWNLOAD_LIMITS, startTimer: (fire: () => void, ms: number) => {
      const timer = { due: now + ms, fire };
      timers.add(timer);
      return () => { timers.delete(timer); };
    } } satisfies ReleaseDownloadLimits,
    pending: () => timers.size,
    async advance(ms: number): Promise<void> {
      const target = now + ms;
      for (;;) {
        const next = [...timers].filter((timer) => timer.due <= target).sort((a, b) => a.due - b.due)[0];
        if (!next) break;
        timers.delete(next);
        now = next.due;
        next.fire();
        await flush();
      }
      now = target;
      await flush();
    },
  };
}

/** A body the test feeds a chunk at a time. */
function controlledBody() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  return {
    stream,
    async push(bytes: number): Promise<void> { controller.enqueue(new Uint8Array(bytes)); await flush(); },
    end(): void { controller.close(); },
  };
}

/** Settles `promise` into a value the test can inspect without an unhandled rejection. */
function observe<T>(promise: Promise<T>) {
  const state: { done: boolean; value?: T; error?: unknown } = { done: false };
  promise.then((value) => { state.done = true; state.value = value; }, (error) => { state.done = true; state.error = error; });
  return state;
}

const asFetch = (fn: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>) =>
  fn as unknown as typeof fetch;

describe('release download limits', () => {
  test('a body that stops sending data ends after the 60-second stall limit, not before', async () => {
    const clock = manualClock();
    const body = controlledBody();
    let signal: AbortSignal | undefined;
    const download = observe(downloadReleaseBytes({ url: URL_GITHUB, maximum: 1_000, codes: CODES, limits: clock.limits,
      fetcher: asFetch(async (_input, init) => { signal = init?.signal ?? undefined; return new Response(body.stream); }) }));
    await flush();
    await body.push(10);
    await clock.advance(59_999);
    expect(download.done).toBe(false);
    await clock.advance(1);
    expect(download.done).toBe(true);
    const error = download.error as ReleaseDownloadError;
    expect(error).toBeInstanceOf(ReleaseDownloadError);
    expect(error.message).toBe('release-download-unavailable');
    expect(error.host).toBe('github.com');
    expect(error.reason).toEqual({ kind: 'stalled', afterMs: 60_000 });
    // The real connection is closed, and no timer is left behind.
    expect(signal?.aborted).toBe(true);
    expect(clock.pending()).toBe(0);
  });

  test('no response headers for 60 seconds is the same stall', async () => {
    const clock = manualClock();
    const download = observe(downloadReleaseBytes({ url: URL_GITHUB, maximum: 1_000, codes: CODES, limits: clock.limits,
      fetcher: asFetch(() => new Promise<Response>(() => undefined)) }));
    await flush();
    await clock.advance(59_999);
    expect(download.done).toBe(false);
    await clock.advance(1);
    expect((download.error as ReleaseDownloadError).reason).toEqual({ kind: 'stalled', afterMs: 60_000 });
  });

  test('a body slower than the old 30-second total, that never pauses for 60 seconds, completes', async () => {
    const clock = manualClock();
    const body = controlledBody();
    const download = observe(downloadReleaseBytes({ url: URL_GITHUB, maximum: 1_000, codes: CODES, limits: clock.limits,
      fetcher: asFetch(async () => new Response(body.stream)) }));
    await flush();
    for (let piece = 0; piece < 10; piece++) {
      await clock.advance(59_000);
      await body.push(10);
    }
    body.end();
    await flush();
    expect(download.error).toBeUndefined();
    expect(download.value?.byteLength).toBe(100);
    expect(clock.pending()).toBe(0);
  });

  test('a link that trickles forever ends at the 15-minute cap', async () => {
    const clock = manualClock();
    const body = controlledBody();
    const download = observe(downloadReleaseBytes({ url: URL_GITHUB, maximum: 100_000, codes: CODES, limits: clock.limits,
      fetcher: asFetch(async () => new Response(body.stream)) }));
    await flush();
    for (let elapsed = 0; elapsed < 15 * 60_000 && !download.done; elapsed += 50_000) {
      await body.push(1);
      await clock.advance(50_000);
    }
    expect((download.error as ReleaseDownloadError).reason).toEqual({ kind: 'deadline', afterMs: 15 * 60_000 });
    expect((download.error as Error).message).toBe('release-download-unavailable');
  });

  test('an HTTP status, an unreachable host and an oversized body keep their codes and say why', async () => {
    const run = (fetcher: typeof fetch, maximum = 1_000) =>
      downloadReleaseBytes({ url: 'https://dl.cosyncing.com/broker-v0.11.0/cosyncing-app.js', maximum, codes: CODES, fetcher });
    const http = await run(asFetch(async () => new Response('busy', { status: 503 }))).catch((error) => error);
    expect([http.message, http.host, http.reason]).toEqual(['release-download-unavailable', 'dl.cosyncing.com',
      { kind: 'http', status: 503 }]);
    const reset = await run(asFetch(async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }))
      .catch((error) => error);
    expect([reset.message, reset.reason]).toEqual(['release-download-unavailable', { kind: 'unreachable', code: 'ECONNRESET' }]);
    // A code on the cause counts too; an error with none still reads as unreachable, without inventing one.
    const caused = await run(asFetch(async () => { throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }); }))
      .catch((error) => error);
    expect(caused.reason).toEqual({ kind: 'unreachable', code: 'ENOTFOUND' });
    const bare = await run(asFetch(async () => { throw new Error('offline'); })).catch((error) => error);
    expect(bare.reason).toEqual({ kind: 'unreachable' });
    const declared = await run(asFetch(async () => new Response('x', { headers: { 'content-length': '5000' } })))
      .catch((error) => error);
    expect([declared.message, declared.reason]).toEqual(['release-download-too-large', { kind: 'too-large' }]);
    const streamed = await run(asFetch(async () => new Response(new Uint8Array(3_000))), 1_000).catch((error) => error);
    expect([streamed.message, streamed.reason]).toEqual(['release-download-too-large', { kind: 'too-large' }]);
    // A body that breaks mid-transfer is a transport failure with its code.
    const broken = await run(asFetch(async () => new Response(new ReadableStream({
      pull(controller) { controller.error(Object.assign(new Error('reset'), { code: 'ECONNRESET' })); },
    })))).catch((error) => error);
    expect([broken.message, broken.reason]).toEqual(['release-download-unavailable', { kind: 'unreachable', code: 'ECONNRESET' }]);
  });

  test('a caller keeps its own codes, and may require a body', async () => {
    const codes = { unavailable: 'desktop-update-download-failed', tooLarge: 'desktop-update-download-too-large' };
    const empty = await downloadReleaseBytes({ url: URL_GITHUB, maximum: 10, codes, bodyRequired: true,
      fetcher: asFetch(async () => new Response(null)) }).catch((error) => error);
    expect(empty.message).toBe('desktop-update-download-failed');
    const big = await downloadReleaseBytes({ url: URL_GITHUB, maximum: 10, codes,
      fetcher: asFetch(async () => new Response(new Uint8Array(20))) }).catch((error) => error);
    expect(big.message).toBe('desktop-update-download-too-large');
    expect(await downloadReleaseBytes({ url: URL_GITHUB, maximum: 10, codes: CODES,
      fetcher: asFetch(async () => new Response(null)) })).toEqual(new Uint8Array());
  });

  test('a download through the system proxy names it', async () => {
    const fetcher = createSystemProxyFetch({
      platform: 'win32', env: {},
      settings: async () => ({ enabled: true, server: '127.0.0.1:10808' }),
      fetch: asFetch(async (_input, init) => {
        expect((init as BunFetchRequestInit | undefined)?.proxy).toBe('http://127.0.0.1:10808');
        throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
      }),
    });
    const error = await downloadReleaseBytes({ url: URL_GITHUB, maximum: 10, codes: CODES, fetcher }).catch((e) => e);
    expect([error.reason, error.systemProxy]).toEqual([{ kind: 'unreachable', code: 'ECONNREFUSED' }, '127.0.0.1:10808']);
  });
});

describe('release download failure summary', () => {
  const stalled: ReleaseDownloadAttempt = { host: 'dl.cosyncing.com', code: 'release-download-unavailable',
    reason: { kind: 'stalled', afterMs: 60_000 } };
  const reset: ReleaseDownloadAttempt = { host: 'github.com', code: 'release-download-unavailable',
    reason: { kind: 'unreachable', code: 'ECONNRESET' } };

  test('each attempt is named, then what was unchanged, then the proxy hint when the network failed every time', () => {
    expect(releaseDownloadFailureSummary('cosyncing 0.11.0', [stalled, reset], 'The installed version was not changed.'))
      .toBe('cosyncing 0.11.0 could not be downloaded: dl.cosyncing.com stopped sending data for 60 seconds; github.com '
        + `could not be reached (ECONNRESET). The installed version was not changed. ${RELEASE_DOWNLOAD_PROXY_HINT}`);
    expect(RELEASE_DOWNLOAD_PROXY_HINT).toBe('If this network needs a proxy, set HTTPS_PROXY, or turn on the system proxy '
      + 'on Windows, then run cosy update again.');
  });

  test('every reason has its own words; a copy that arrived wrong earns no proxy hint, a 404 beside a network failure does', () => {
    const attempt = (host: string, reason: ReleaseDownloadAttempt['reason'], code = 'release-download-unavailable') =>
      ({ host, code, ...(reason ? { reason } : {}) });
    expect(releaseDownloadFailureSummary('The paired web client', [
      attempt('dl.cosyncing.com', { kind: 'size' }, 'release-web-sidecar-size-mismatch'),
      attempt('github.com', { kind: 'checksum' }, 'release-web-sidecar-checksum-mismatch'),
    ], 'The installed version was not changed.')).toBe('The paired web client could not be downloaded: dl.cosyncing.com sent '
      + 'a copy whose size does not match the signed release; github.com sent a copy whose checksum does not match the '
      + 'signed release. The installed version was not changed.');
    expect(releaseDownloadFailureSummary('The Bun 1.4.5 runtime this release needs', [
      attempt('github.com', { kind: 'deadline', afterMs: 15 * 60_000 }),
    ], 'Nothing was changed.')).toBe('The Bun 1.4.5 runtime this release needs could not be downloaded: github.com did not '
      + `finish the download within 15 minutes. Nothing was changed. ${RELEASE_DOWNLOAD_PROXY_HINT}`);
    // 5xx and 429 are the network's; a 404 is an answer, and says nothing about the route.
    expect(releaseDownloadFailureSummary('The cosyncing release', [attempt('github.com', { kind: 'http', status: 502 })], 'X.'))
      .toEndWith(RELEASE_DOWNLOAD_PROXY_HINT);
    expect(releaseDownloadFailureSummary('The cosyncing release', [attempt('github.com', { kind: 'http', status: 429 })], 'X.'))
      .toEndWith(RELEASE_DOWNLOAD_PROXY_HINT);
    expect(releaseDownloadFailureSummary('The cosyncing release', [
      attempt('dl.cosyncing.com', { kind: 'http', status: 404 }), attempt('github.com', { kind: 'unreachable' }),
    ], 'X.')).toBe('The cosyncing release could not be downloaded: dl.cosyncing.com answered HTTP 404; github.com could '
      + `not be reached. X. ${RELEASE_DOWNLOAD_PROXY_HINT}`);
    // Only answers, no network failure: no hint.
    expect(releaseDownloadFailureSummary('The cosyncing release', [
      attempt('dl.cosyncing.com', { kind: 'http', status: 404 }), attempt('github.com', { kind: 'http', status: 404 }),
    ], 'X.')).toBe('The cosyncing release could not be downloaded: dl.cosyncing.com answered HTTP 404; github.com answered '
      + 'HTTP 404. X.');
    // A copy that arrived wrong rules the hint out, even beside a stall.
    expect(releaseDownloadFailureSummary('cosyncing 0.11.0', [
      attempt('dl.cosyncing.com', { kind: 'checksum' }, 'release-artifact-checksum-mismatch'),
      attempt('github.com', { kind: 'stalled', afterMs: 60_000 }),
    ], 'X.')).not.toContain(RELEASE_DOWNLOAD_PROXY_HINT);
    expect(releaseDownloadFailureSummary('The desktop client', [
      attempt('github.com', { kind: 'too-large' }, 'release-download-too-large'),
    ], 'X.')).toBe('The desktop client could not be downloaded: github.com sent more data than the release allows. X.');
    // A source whose copy was refused for what it said, not its bytes, is still named, with its code.
    expect(releaseDownloadFailureSummary('cosyncing 0.11.0', [
      attempt('dl.cosyncing.com', undefined, 'release-source-behind'), reset,
    ], 'X.')).toBe('cosyncing 0.11.0 could not be downloaded: dl.cosyncing.com did not provide a usable copy '
      + `(release-source-behind); github.com could not be reached (ECONNRESET). X. ${RELEASE_DOWNLOAD_PROXY_HINT}`);
  });

  test('a system proxy is named with the host it carried', () => {
    expect(releaseDownloadFailureSummary('cosyncing 0.11.0', [{ ...reset, systemProxy: '127.0.0.1:10808' }], 'X.'))
      .toBe('cosyncing 0.11.0 could not be downloaded: github.com, through the system proxy 127.0.0.1:10808, could not be '
        + `reached (ECONNRESET). X. ${RELEASE_DOWNLOAD_PROXY_HINT}`);
  });

  test('only a failure whose last attempt failed on its bytes or transport is described this way', () => {
    const download = new ReleaseDownloadError('release-download-unavailable', URL_GITHUB, { kind: 'http', status: 503 });
    expect(failedDownloadAttempts(download)).toEqual([{ host: 'github.com', code: 'release-download-unavailable',
      reason: { kind: 'http', status: 503 } }]);
    expect(failedDownloadAttempts(new ReleaseSourcesError([reset, { host: 'github.com', code: 'release-manifest-signature-invalid' }],
      new Error('release-manifest-signature-invalid')))).toBeUndefined();
    expect(failedDownloadAttempts(new ReleaseSourcesError([stalled, reset], new Error('release-download-unavailable'))))
      .toEqual([stalled, reset]);
    expect(failedDownloadAttempts(new Error('release-downgrade-refused'))).toBeUndefined();
  });
});
