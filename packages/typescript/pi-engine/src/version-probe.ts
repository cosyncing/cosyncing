/**
 * Bounded, asynchronous, cached `--version` probes for the Pi-family readiness gates.
 *
 * Readiness asks the resolved launcher, or its interpreter, what version it is. That question
 * used to be a synchronous spawn: the broker's event loop stopped until the child answered or
 * its deadline killed it, so a slow interpreter stalled every request and every roster leg
 * behind it, and no sweep budget could interrupt it. The probe now runs asynchronously
 * through the shared invocation boundary (Windows batch launchers keep its private cmd.exe
 * encoding), with the same deadline and kill.
 *
 * Answers are held per executable identity rather than per call:
 * - one probe at a time per identity, which concurrent callers share;
 * - an answer is reused until the resolved file changes (path, device, inode, size, mtime or
 *   ctime: an install, update or downgrade rewrites or replaces the file), or for at most
 *   {@link PI_FAMILY_VERSION_ANSWER_TTL_MS};
 * - a failure or timeout is reused for {@link PI_FAMILY_VERSION_FAILURE_TTL_MS}, so a hung
 *   binary costs one timeout per window rather than one per caller.
 */
import { statSync } from 'node:fs';
import { probeResolvedInvocation, type ResolvedInvocation } from '@cosyncing/adapter-api';

/**
 * What a bounded `--version` probe learned. A launcher that answered something unusable and one
 * that did not answer in time are different facts, and telling an operator to reinstall is only
 * right for the first.
 */
export interface PiFamilyVersionAnswer {
  output?: string;
  /** The probe hit its own deadline. Says nothing about the installation. */
  timedOut?: boolean;
}

/** Each attempt's deadline: about one second is normal for a Windows npm shim (Node plus cmd.exe). */
export const PI_FAMILY_VERSION_PROBE_TIMEOUT_MS = 3_000;

/**
 * Attempts for a probe that times out: one retry, and only for a timeout.
 *
 * The three-second budget disappears when the machine is busy: a native Windows qualification run
 * starting a broker beside this call had session creation refused, telling the operator to
 * reinstall a perfectly good Pi. A busy host gets a second chance; a launcher that cannot answer still fails
 * fast, and a launcher that answers wrongly is never retried at all.
 */
const VERSION_PROBE_ATTEMPTS = 2;

/**
 * How long an answer is trusted for one executable identity.
 *
 * The identity key changes whenever the resolved file is rewritten or replaced, so the window is
 * only the backstop for what the key cannot see, such as a version-manager shim whose own file
 * stays the same while the version it selects changes. Five minutes bounds how long such a switch
 * goes unseen; the re-probe runs off the event loop, so its cost is one short child process.
 */
export const PI_FAMILY_VERSION_ANSWER_TTL_MS = 5 * 60_000;

/** How long a failed or timed-out probe is remembered before the same identity is asked again. */
export const PI_FAMILY_VERSION_FAILURE_TTL_MS = 30_000;

const VERSION_PROBE_MAX_OUTPUT_BYTES = 64 * 1024;
const VERSION_ANSWER_CACHE_LIMIT = 32;

export interface PiFamilyVersionProbeOptions {
  /** Each attempt's deadline; defaults to {@link PI_FAMILY_VERSION_PROBE_TIMEOUT_MS}. */
  timeoutMs?: number;
  answerTtlMs?: number;
  failureTtlMs?: number;
  /** Test seam for the cache windows; production uses `Date.now`. */
  clock?: () => number;
}

export interface PiFamilyVersionProbe {
  /**
   * The bounded `--version` answer of `invocation`, from the cache when its identity is unchanged.
   * `discriminator` names anything else the answer is checked against (the package version installed
   * beside a Windows shim): a different value is a different question and is probed again.
   */
  (invocation: ResolvedInvocation, env: NodeJS.ProcessEnv, discriminator?: string): Promise<PiFamilyVersionAnswer>;
  /** Forget every held answer. A probe already running still settles, but is no longer shared. */
  clear(): void;
}

async function probeOnce(
  invocation: ResolvedInvocation,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<PiFamilyVersionAnswer> {
  try {
    const probe = await probeResolvedInvocation(invocation, ['--version'], {
      env: { ...env },
      timeout: timeoutMs,
      maxBuffer: VERSION_PROBE_MAX_OUTPUT_BYTES,
    });
    // A killed probe is a DEADLINE, not an answer: nothing was learned about the launcher.
    if (probe.timedOut) return { timedOut: true };
    if (probe.error || probe.status !== 0) return {};
    return { output: `${probe.stdout}\n${probe.stderr}`.trim() };
  } catch {
    return {};
  }
}

async function boundedProbe(
  invocation: ResolvedInvocation,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<PiFamilyVersionAnswer> {
  let answer: PiFamilyVersionAnswer = {};
  for (let attempt = 1; attempt <= VERSION_PROBE_ATTEMPTS; attempt += 1) {
    answer = await probeOnce(invocation, env, timeoutMs);
    if (!answer.timedOut) return answer;
  }
  return answer;
}

/** The search path the child inherits, whatever the key's casing (Windows writes `Path`). */
function searchPath(env: NodeJS.ProcessEnv): string {
  return Object.keys(env)
    .filter((key) => key.toLowerCase() === 'path')
    .sort()
    .map((key) => env[key] ?? '')
    .join('\0');
}

/**
 * The identity of the file `resolveInvocation` landed on (a symlink is followed to its target).
 * Undefined when it cannot be read, and then nothing is cached: there is no identity to hold an
 * answer against.
 */
function identityKey(
  invocation: ResolvedInvocation,
  env: NodeJS.ProcessEnv,
  discriminator: string | undefined,
): string | undefined {
  try {
    const stat = statSync(invocation.originalPath);
    return [
      invocation.kind,
      invocation.originalPath,
      stat.dev,
      stat.ino,
      stat.size,
      stat.mtimeMs,
      stat.ctimeMs,
      searchPath(env),
      discriminator ?? '',
    ].join('\0');
  } catch {
    return undefined;
  }
}

/** A version probe with its own cache; each readiness gate holds one. */
export function createPiFamilyVersionProbe(options: PiFamilyVersionProbeOptions = {}): PiFamilyVersionProbe {
  const timeoutMs = options.timeoutMs ?? PI_FAMILY_VERSION_PROBE_TIMEOUT_MS;
  const answerTtlMs = options.answerTtlMs ?? PI_FAMILY_VERSION_ANSWER_TTL_MS;
  const failureTtlMs = options.failureTtlMs ?? PI_FAMILY_VERSION_FAILURE_TTL_MS;
  const clock = options.clock ?? Date.now;
  const answers = new Map<string, { answer: PiFamilyVersionAnswer; expiresAt: number }>();
  const flights = new Map<string, Promise<PiFamilyVersionAnswer>>();
  let generation = 0;

  const probe = (
    invocation: ResolvedInvocation,
    env: NodeJS.ProcessEnv,
    discriminator?: string,
  ): Promise<PiFamilyVersionAnswer> => {
    const key = identityKey(invocation, env, discriminator);
    if (key === undefined) return boundedProbe(invocation, env, timeoutMs);
    const held = answers.get(key);
    if (held) {
      if (held.expiresAt > clock()) return Promise.resolve(held.answer);
      answers.delete(key);
    }
    const running = flights.get(key);
    if (running) return running;
    const startedIn = generation;
    const flight = boundedProbe(invocation, env, timeoutMs)
      .catch((): PiFamilyVersionAnswer => ({}))
      .then((answer) => {
        // After clear() this flight is no longer shared, and a newer one may hold its key.
        if (startedIn !== generation) return answer;
        flights.delete(key);
        // Timed from the answer, not the request: a slow probe must not arrive already expired.
        const ttl = answer.output !== undefined ? answerTtlMs : failureTtlMs;
        answers.set(key, { answer, expiresAt: clock() + ttl });
        while (answers.size > VERSION_ANSWER_CACHE_LIMIT) {
          const oldest = answers.keys().next().value;
          if (oldest === undefined) break;
          answers.delete(oldest);
        }
        return answer;
      });
    flights.set(key, flight);
    return flight;
  };

  return Object.assign(probe, {
    clear(): void {
      generation += 1;
      answers.clear();
      flights.clear();
    },
  });
}
