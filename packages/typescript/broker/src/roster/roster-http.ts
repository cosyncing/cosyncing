/**
 * Pure HTTP helpers for the roster endpoint (`GET /api/sessions`), split out of `main.ts` so they can be
 * unit-tested without importing `main.ts` (which starts a `Bun.serve` at import time). Covers content
 * negotiation (gzip q-values), the recency window filter, and the gzip + weak-ETag/304 JSON response.
 */

const DAY_MS = 86_400_000;

/** Map the roster `?window=` value to a max age in ms, or undefined for "all"/unset (no filter). */
export function parseSessionWindowMs(v: string | null): number | undefined {
  const custom = /^(\d+)d$/.exec((v ?? '').trim());
  if (custom) {
    const days = Number(custom[1]);
    if (Number.isSafeInteger(days) && days > 0 && days <= 36500) return days * DAY_MS;
    throw new Error('window days must be an integer from 1 to 36500');
  }
  if (/d$/.test((v ?? '').trim())) throw new Error('window days must be an integer from 1 to 36500');
  switch ((v ?? '').trim()) {
    case '1d': return DAY_MS;
    case '7d': return 7 * DAY_MS;
    case '1m': return 30 * DAY_MS;
    case '2m': return 60 * DAY_MS;
    case '6m': return 180 * DAY_MS;
    default: return undefined; // 'all', '', or anything unrecognized → no filter
  }
}

/** Filter a roster to sessions active within `windowMs` (by `updatedAt`, falling back to `createdAt`).
 *
 *  Pinned and non-idle sessions are always kept regardless of age. A
 *  window must never hide something the user cannot get back another way.
 *
 *  An unpinned idle session with NO timestamp at all is DROPPED from a bounded window, and kept only by the "all"
 *  window. This reverses the earlier rule, which kept it so an adapter regression that lost `updatedAt`
 *  could not make a session silently vanish. That protection was real and the cost was worse: an undatable
 *  row is a row the client cannot place on its timeline, so a seven-day window on a macOS host answered with
 *  exactly one session — a 24-day-old rollout whose only surviving record was a live connection's
 *  timestamp-free `SessionInfo` — while the same roster at thirty days held thirty-nine. A row nobody can
 *  date belongs to no window, and the honest place to see it is the unbounded one, which shows every session
 *  and is one tap away. `windowMs === undefined` (the "all" window) returns the list unchanged. */
export function filterSessionsByWindow<T extends { status: string; updatedAt?: number; createdAt?: number }>(
  sessions: T[],
  windowMs: number | undefined,
  now: number,
  pinned?: (row: T) => boolean,
): T[] {
  if (windowMs === undefined) return sessions;
  const cutoff = now - windowMs;
  return sessions.filter((s) => {
    if (s.status !== 'idle' || pinned?.(s)) return true; // working / needs-input — never age out
    const ts = s.updatedAt ?? s.createdAt;
    return ts === undefined ? false : ts >= cutoff; // un-datable idle → not in ANY bounded window
  });
}

/** Apply the same cutoff to the live journal without breaking revision
 * continuity. An out-of-window session becomes a transcript-free removal, so
 * the client advances its cursor and cannot decode or resurrect the row. */
export function filterRosterDeltasByWindow<
  T extends { status: string; updatedAt?: number; createdAt?: number },
  D extends {
    revision: number;
    machine: string;
    tool: string;
    sessionId: string;
    changedFields: string[];
    session?: T;
    removed?: true;
  },
>(deltas: D[], windowMs: number | undefined, now: number): D[] {
  if (windowMs === undefined) return deltas;
  return deltas.map((delta) => {
    if (
      delta.removed ||
      !delta.session ||
      filterSessionsByWindow([delta.session], windowMs, now).length > 0
    ) {
      return delta;
    }
    return {
      revision: delta.revision,
      machine: delta.machine,
      tool: delta.tool,
      sessionId: delta.sessionId,
      changedFields: ['removed'],
      removed: true,
    } as D;
  });
}

/** First instant an included idle row ages out of a windowed representation.
 *
 * A roster revision does not change as wall time passes, so ETag caches must
 * expire at this boundary instead of returning 304 forever. */
export function sessionWindowRepresentationExpiry<
  T extends { status: string; updatedAt?: number; createdAt?: number },
>(sessions: T[], windowMs: number | undefined, pinned?: (row: T) => boolean): number | undefined {
  if (windowMs === undefined) return undefined;
  let earliest: number | undefined;
  for (const session of sessions) {
    if (session.status !== 'idle' || pinned?.(session)) continue;
    const timestamp = session.updatedAt ?? session.createdAt;
    if (timestamp === undefined) continue;
    // The cutoff is inclusive: membership changes one millisecond later.
    const expiry = timestamp + windowMs + 1;
    earliest = earliest === undefined ? expiry : Math.min(earliest, expiry);
  }
  return earliest;
}

/** Whether the client accepts gzip per Accept-Encoding, honoring q-values (`gzip;q=0` means "no", and a
 *  `*` wildcard applies when gzip isn't named). A plain substring check would wrongly gzip `gzip;q=0`. */
export function acceptsGzip(req: Request | undefined): boolean {
  const header = req?.headers.get('accept-encoding');
  if (!header) return false;
  let gzipQ: number | undefined;
  let wildcardQ: number | undefined;
  for (const part of header.split(',')) {
    const [tokenRaw, ...params] = part.trim().split(';');
    const token = (tokenRaw ?? '').trim().toLowerCase();
    if (token !== 'gzip' && token !== '*') continue;
    let q = 1;
    for (const p of params) {
      const m = p.trim().match(/^q=([0-9]*\.?[0-9]+)$/i);
      if (m) q = Number(m[1]);
    }
    if (token === 'gzip') gzipQ = q;
    else wildcardQ = q;
  }
  return (gzipQ ?? wildcardQ ?? 0) > 0;
}

/** RFC 7232 If-None-Match test for our weak ETags: `*` matches any current representation, otherwise the
 *  header is a comma-separated list of entity-tags, each compared to `tag` with the WEAK comparison (the
 *  `W/` prefix is ignored on both sides). Our own client sends exactly one weak tag, but a proxy/browser
 *  cache may send a list or `*` — plain `===` would miss those and force a needless full 200. */
export function ifNoneMatchMatches(header: string | null, tag: string): boolean {
  if (!header) return false;
  const opaque = (t: string) => t.trim().replace(/^W\//i, '');
  const want = opaque(tag);
  for (const raw of header.split(',')) {
    const candidate = raw.trim();
    if (candidate === '*') return true;
    if (opaque(candidate) === want) return true;
  }
  return false;
}

/** What `/api/sessions` remembers about the last body it built for one window. */
export interface CachedRosterRepresentation {
  /** Roster revision the body was built at. */
  revision: number;
  /** Whether that body was the whole roster; see {@link rosterRepresentationIsReusable}. */
  complete: boolean;
  /** When the window's oldest in-range row ages out, if it has one. */
  expiresAt?: number;
}

/**
 * Whether the remembered body may still answer, subject to the ETag matching.
 *
 * The revision is what normally releases a client from a cached answer, and that
 * is exactly what an INCOMPLETE body cannot rely on. A roster served ahead of
 * its sweep may reconcile to the very same rows -- no change, no revision -- and
 * the client would hold `complete: false` forever on a roster that had been
 * complete all along, with no poll ever reaching discovery again to find out.
 *
 * So an incomplete representation is never reusable. It costs one full answer on
 * the next poll, which is self-limiting: the first complete one restores 304s.
 */
export function rosterRepresentationIsReusable(
  cached: CachedRosterRepresentation | undefined,
  options: { force: boolean; revision: number; now: number },
): boolean {
  if (options.force || !cached) return false;
  if (cached.expiresAt !== undefined && options.now >= cached.expiresAt) return false;
  if (!cached.complete) return false;
  return cached.revision === options.revision;
}

/** JSON response that gzips when the client accepts it and the body is worth it, with an optional weak
 *  ETag → 304 on a matching If-None-Match. Built for the roster: its ~2 MB payload is re-polled every
 *  few seconds, and a phone over the tailnet was starving on it (gzip ~10×; 304 skips it entirely when
 *  unchanged). `cache-control: no-cache` lets a manual If-None-Match round-trip without a stale cache hit. */
export function jsonMaybe(req: Request, data: unknown, opts: { etag?: boolean; cacheControl?: string } = {}): Response {
  const bodyStr = JSON.stringify(data);
  const headers: Record<string, string> = { 'content-type': 'application/json', vary: 'accept-encoding' };
  if (opts.cacheControl) headers['cache-control'] = opts.cacheControl;
  if (opts.etag) {
    const tag = `W/"${Bun.hash(bodyStr).toString(16)}"`;
    headers.etag = tag;
    if (ifNoneMatchMatches(req.headers.get('if-none-match'), tag)) return new Response(null, { status: 304, headers });
  }
  if (acceptsGzip(req) && Buffer.byteLength(bodyStr) >= 1024) {
    headers['content-encoding'] = 'gzip';
    return new Response(Bun.gzipSync(Buffer.from(bodyStr)), { headers });
  }
  return new Response(bodyStr, { headers });
}
