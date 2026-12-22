import { connect } from 'node:net';

/**
 * One readiness rule for every wait on a broker that was just started: the update's candidate, its rollback
 * and the next run's recovery, `status --readiness` and repair, and setup's post-commit check.
 *
 * A broker that has not opened its port within the starting budget is not coming up, and the wait ends there,
 * as it always did. A broker that HAS opened its port is alive and loading, and on a slow host that takes a
 * while: measured on a Windows laptop on 2026-12-21, the port opened 15-27 s after `cosy restart` and
 * `/api/health` answered at 40-45 s. A flat 30 s budget rolled that healthy candidate back, and then failed the
 * rollback's and every later recovery's check the same way. So a listening broker is waited for up to the
 * readiness cap, measured from the start of the wait, for as long as its port keeps accepting connections. A
 * port that stops accepting after it had accepted means the process died; that ends the wait at once instead
 * of at the cap.
 *
 * Only an UNANSWERED probe (refused, reset or timed out) is waited past the starting budget. A probe that was
 * answered keeps the meaning its caller gives it: ready; decisive (a foreign service, a 4xx, a malformed
 * document, a failed unit), which ends the wait at once; or not yet (a wrong version or build, an unaccepted
 * credential), which is retried within the starting budget exactly as before.
 */

/** How long a broker that is listening has to answer, from the start of the wait. Owner decision 2026-12-21. */
export const BROKER_READINESS_CAP_MS = 120_000;

/** The fewest milliseconds between two "listening and still starting" notes. */
export const BROKER_READINESS_PROGRESS_INTERVAL_MS = 10_000;

/**
 * Ceiling on one port probe. A listening socket is accepted by the kernel even while the broker's JavaScript
 * thread is busy, so an open port connects at once. Windows retries a refused loopback SYN before it reports
 * the refusal, which takes one to two seconds, so a shorter ceiling there would read every closed port as
 * "unknown" and a broker that died could never be told from one that is still loading.
 */
export const BROKER_PORT_PROBE_TIMEOUT_MS = process.platform === 'win32' ? 3_000 : 1_000;

export type BrokerPortState = 'open' | 'closed' | 'unknown';

/** Whether `host:port` accepts a TCP connection: `closed` only for a refusal, `unknown` for anything else. */
export type BrokerPortProbe = (host: string, port: number, timeoutMs: number) => Promise<BrokerPortState>;

/** What one health probe said, and what the caller wants to keep from it. */
export interface BrokerReadinessSample<T> {
  /**
   * `ready`: done. `decisive`: an answer waiting cannot change; the wait ends. `answered`: an answer that is
   * not ready yet, retried within the starting budget. `unanswered`: nothing answered the request.
   */
  kind: 'ready' | 'decisive' | 'answered' | 'unanswered';
  value: T;
}

export type BrokerReadinessOutcome<T> =
  | { status: 'ready' | 'decisive'; value: T }
  /** The last probe was answered, but not as ready, when the starting budget ran out. */
  | { status: 'not-ready'; value: T }
  /** The caller's secondary bound on the number of probes ran out first. */
  | { status: 'attempts-exhausted'; value: T }
  /** Nothing ever accepted a connection on the port within the starting budget. */
  | { status: 'never-listened'; value: T; port: number; withinMs: number }
  /** The port accepted connections up to the cap, and the request was never answered. */
  | { status: 'no-answer'; value: T; port: number; withinMs: number }
  /** The port refused connections after it had accepted them: the process that held it is gone. */
  | { status: 'stopped-listening'; value: T; port: number; afterMs: number };

export interface BrokerReadinessOptions<T> {
  /** The broker's internal URL; the port probe connects to its host and port. */
  url: string;
  /** One health probe. `timeoutMs` is what it may take; `remainingMs` is what is left of the current budget. */
  probe: (budget: { timeoutMs: number; remainingMs: () => number }) => Promise<BrokerReadinessSample<T>>;
  /** How long the broker has to open its port. */
  startingMs: number;
  /** How long a listening broker has to answer, from the start of the wait. */
  capMs?: number;
  /** Ceiling on one health probe; each is also capped by what is left of the current budget. */
  probeTimeoutMs: number;
  /** Pause between probes. */
  delayMs: number;
  /** A secondary bound on the number of health probes. Absent, the budgets alone bound the wait. */
  attempts?: number;
  probePort?: BrokerPortProbe;
  /** Monotonic milliseconds. */
  clock?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  /** Told, at most every {@link BROKER_READINESS_PROGRESS_INTERVAL_MS}, that the broker listens but has not answered. */
  onStillStarting?: (elapsedMs: number) => void;
}

/** The loopback host and port a broker URL names, or undefined for one that names neither. */
function brokerEndpoint(url: string): { host: string; port: number } | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
    const host = parsed.hostname.replace(/^\[(.*)\]$/, '$1');
    return host && Number.isSafeInteger(port) && port > 0 && port < 65_536 ? { host, port } : undefined;
  } catch {
    return undefined;
  }
}

/** Open one TCP connection to `host:port` and close it again, within `timeoutMs`. */
export function probeBrokerPort(host: string, port: number, timeoutMs: number): Promise<BrokerPortState> {
  if (!host || !Number.isSafeInteger(port) || port < 1 || port > 65_535) return Promise.resolve('unknown');
  return new Promise((settle) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const socket = connect({ host, port });
    const finish = (state: BrokerPortState): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      settle(state);
    };
    socket.once('connect', () => finish('open'));
    socket.once('error', (error) => finish((error as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? 'closed' : 'unknown'));
    timer = setTimeout(() => finish('unknown'), Math.max(1, timeoutMs));
  });
}

/**
 * Probe until the broker is ready, says something decisive, or one of the readiness rule's budgets runs out.
 * See the module comment for the rule.
 */
export async function awaitBrokerReadiness<T>(options: BrokerReadinessOptions<T>): Promise<BrokerReadinessOutcome<T>> {
  const clock = options.clock ?? (() => performance.now());
  const sleep = options.sleep ?? ((milliseconds: number) => Bun.sleep(milliseconds));
  const startingMs = Math.max(1, options.startingMs);
  const capMs = Math.max(startingMs, options.capMs ?? BROKER_READINESS_CAP_MS);
  const attempts = options.attempts === undefined ? Number.POSITIVE_INFINITY : Math.max(1, options.attempts);
  const delayMs = Math.max(1, options.delayMs);
  const endpoint = brokerEndpoint(options.url);
  const probePort = options.probePort ?? probeBrokerPort;
  const startedAt = clock();
  const elapsed = (): number => clock() - startedAt;
  // `accepting` is the last thing the port was seen to do; `accepted`, whether it ever accepted at all.
  let accepted = false;
  let accepting = false;
  // When a port that had accepted was first seen refusing. Inside the starting budget that may be the restart
  // window -- the previous process letting go of the port before the new one binds it -- so it is remembered
  // rather than acted on, and only becomes the verdict if the port has not reopened by the end of that budget.
  let closedAt: number | undefined;
  // The last probe went unanswered while the port accepted: the cap, not the starting budget, applies.
  let listening = false;
  // Counted from the start, so a broker that answers within the first interval is never reported as slow.
  let reportedAt = startedAt;
  let last: BrokerReadinessSample<T> | undefined;
  const budget = (): number => (listening ? capMs : startingMs);
  const expired = (sample: BrokerReadinessSample<T>): BrokerReadinessOutcome<T> => {
    if (sample.kind !== 'unanswered' || !endpoint) return { status: 'not-ready', value: sample.value };
    if (listening) return { status: 'no-answer', value: sample.value, port: endpoint.port, withinMs: capMs };
    if (closedAt !== undefined) return { status: 'stopped-listening', value: sample.value, port: endpoint.port, afterMs: closedAt };
    return { status: 'never-listened', value: sample.value, port: endpoint.port, withinMs: startingMs };
  };
  for (let attempt = 1; ; attempt += 1) {
    const remaining = budget() - elapsed();
    if (last && remaining <= 0) return expired(last);
    const sample = await options.probe({
      timeoutMs: Math.max(1, Math.min(options.probeTimeoutMs, Math.ceil(remaining))),
      remainingMs: () => budget() - elapsed(),
    });
    last = sample;
    if (sample.kind === 'ready' || sample.kind === 'decisive') return { status: sample.kind, value: sample.value };
    if (sample.kind === 'answered') {
      // Something answered, so the port accepted; whether that something will become ready is the caller's
      // question, and it is asked within the starting budget only.
      accepted = true;
      accepting = true;
      closedAt = undefined;
      listening = false;
    } else if (endpoint) {
      // Probed even at the very end of the starting budget: a port that opened in the last moment is a live
      // broker, and the cap is what bounds it from here.
      const capLeft = capMs - elapsed();
      const port = capLeft > 0
        ? await probePort(endpoint.host, endpoint.port, Math.max(1, Math.min(BROKER_PORT_PROBE_TIMEOUT_MS, Math.ceil(capLeft))))
        : 'unknown';
      if (port === 'open') {
        accepted = true;
        accepting = true;
        closedAt = undefined;
      } else if (port === 'closed') {
        accepting = false;
        if (accepted && closedAt === undefined) closedAt = elapsed();
        if (closedAt !== undefined && elapsed() >= startingMs) {
          return { status: 'stopped-listening', value: sample.value, port: endpoint.port, afterMs: closedAt };
        }
      }
      listening = accepting;
      if (listening && options.onStillStarting && clock() - reportedAt >= BROKER_READINESS_PROGRESS_INTERVAL_MS) {
        reportedAt = clock();
        try { options.onStillStarting(elapsed()); } catch { /* commentary, never control flow */ }
      }
    }
    if (attempt >= attempts) return { status: 'attempts-exhausted', value: sample.value };
    const left = budget() - elapsed();
    if (left <= 0) return expired(sample);
    await sleep(Math.min(delayMs, left));
  }
}

const wholeSeconds = (milliseconds: number): number => Math.max(0, Math.round(milliseconds / 1_000));

/**
 * The clause naming which way a readiness wait ran out, for a caller to put after its own subject:
 * "did not open port 7734 within 30 s", "opened port 7734 but did not answer /api/health within 120 s",
 * "stopped listening on port 7734 after 41 s". Undefined for an outcome that is not one of those three.
 */
export function brokerReadinessFailureClause(outcome: BrokerReadinessOutcome<unknown>, endpoint: string): string | undefined {
  switch (outcome.status) {
    case 'never-listened': return `did not open port ${outcome.port} within ${wholeSeconds(outcome.withinMs)} s`;
    case 'no-answer': return `opened port ${outcome.port} but did not answer ${endpoint} within ${wholeSeconds(outcome.withinMs)} s`;
    case 'stopped-listening': return `stopped listening on port ${outcome.port} after ${wholeSeconds(outcome.afterMs)} s`;
    default: return undefined;
  }
}
