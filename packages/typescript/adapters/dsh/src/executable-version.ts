import { statSync } from 'node:fs';
import { probeResolvedInvocation, resolveInvocation } from '@cosyncing/adapter-api';

/**
 * How long a version read is trusted for one executable identity.
 *
 * An hour, the rule the Reasonix and Cline version checks already follow. It can
 * be that long because the identity below changes whenever the file is rewritten
 * or replaced, which is what an install, update or downgrade does; the TTL bounds
 * only what the identity cannot see (a launcher whose target moved while the
 * launcher itself stayed untouched).
 */
export const DSH_VERSION_SUCCESS_TTL_MS = 60 * 60_000;
/** A failed or timed-out read is retried after this, not on every call. */
export const DSH_VERSION_FAILURE_TTL_MS = 30_000;
/** `dsh --version` is a Node CLI start: about a second on a cold host, never minutes. */
export const DSH_VERSION_PROBE_TIMEOUT_MS = 5_000;

/**
 * What identifies the file a version was read from: its canonical path, device,
 * inode, size, mtime and ctime. A reinstall writes a new file (new inode), an
 * in-place write moves ctime, and no installer can set ctime back.
 */
function executableIdentity(path: string): string | undefined {
  try {
    const stat = statSync(path);
    return [path, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('\0');
  } catch {
    return undefined;
  }
}

/**
 * `<executable> --version`, read without blocking the event loop.
 *
 * It replaced a `Bun.spawnSync`. The managed-host describe path runs it, and the
 * broker re-describes the host on every readiness poll and on every supervision
 * tick that finds the host unready, so a synchronous Node CLI start froze every
 * request the broker was serving for as long as dsh took to print its version.
 *
 * Concurrent callers for the same identity share one child. An answer is kept
 * for {@link DSH_VERSION_SUCCESS_TTL_MS}; a failed start, a non-zero exit, a
 * timeout or empty output for {@link DSH_VERSION_FAILURE_TTL_MS}. A changed
 * identity is never served the old answer.
 */
export class DshExecutableVersionReader {
  private cached?: { key: string; output: string | undefined; expiresAt: number };
  private inFlight?: { key: string; output: Promise<string | undefined> };

  constructor(private readonly options: {
    now: () => number;
    env: NodeJS.ProcessEnv;
    timeoutMs?: number;
  }) {}

  async read(executable: string): Promise<string | undefined> {
    const invocation = resolveInvocation(executable, { env: this.options.env });
    if (!invocation) return undefined;
    const key = executableIdentity(invocation.originalPath);
    const cached = this.cached;
    if (key !== undefined && cached?.key === key && cached.expiresAt > this.options.now()) return cached.output;
    const running = this.inFlight;
    if (key !== undefined && running?.key === key) return running.output;
    const output = probeResolvedInvocation(invocation, ['--version'], {
      env: this.options.env,
      timeout: this.options.timeoutMs ?? DSH_VERSION_PROBE_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    }).then((probe) => {
      if (probe.error || probe.status !== 0) return undefined;
      return `${probe.stdout}${probe.stderr}`.trim() || undefined;
    }, () => undefined);
    if (key === undefined) return output; // nothing to tie an answer to, so nothing is kept
    const flight = { key, output };
    this.inFlight = flight;
    try {
      const answer = await output;
      this.cached = {
        key,
        output: answer,
        expiresAt: this.options.now() + (answer === undefined ? DSH_VERSION_FAILURE_TTL_MS : DSH_VERSION_SUCCESS_TTL_MS),
      };
      return answer;
    } finally {
      if (this.inFlight === flight) this.inFlight = undefined;
    }
  }
}
