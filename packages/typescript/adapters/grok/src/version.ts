/** Exact native-version qualification for every Grok child start. */
import { statSync } from 'node:fs';
import {
  reportedProductVersion,
  resolveInvocation,
  probeResolvedInvocation,
  type ResolvedInvocation,
} from '@cosyncing/adapter-api';
import { grokVersionAllowsDrive } from './store.ts';

/**
 * The environment every Grok child starts with, in-place self-updater off.
 *
 * Grok updates itself during an ACP bring-up, not during the `--version` probe:
 * measured, a guarded and an unguarded probe both left `checked_at` unchanged,
 * while `~/.grok/logs/unified.jsonl` recorded a full bring-up in the same second
 * the binary moved 1.0.13 to 1.0.24 under an unattended broker.
 *
 * The gate above is why that matters. It revalidates on every child start and
 * correctly revokes ownership once the binary moves — but revoking is all it can
 * do. An adapter that hands its children the ambient environment is pointing
 * that gate at a target the children themselves can move, so a long-running
 * broker eventually refuses every Drive leg against a version the operator never
 * chose to install.
 *
 * `GROK_DISABLE_AUTOUPDATER` is read by the shipped binary. This suppresses
 * updates only in children Cosyncing spawns; a user's own `grok update` is
 * untouched and stays the supported way to move versions deliberately.
 */
export function grokChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, GROK_DISABLE_AUTOUPDATER: '1' };
}

/**
 * How long the ROSTER trusts a version answer for one executable identity: an
 * hour, the rule the Reasonix and Cline gates follow. A failed or timed-out probe
 * is trusted for {@link GROK_VERSION_FAILURE_TTL_MS} only.
 */
export const GROK_VERSION_SUCCESS_TTL_MS = 60 * 60_000;
export const GROK_VERSION_FAILURE_TTL_MS = 30_000;

/**
 * The exact-version gate, asked of the binary NOW.
 *
 * Every mutable decision asks the binary now: Create, the model and mode
 * catalogs, a Resume attach, and every lazy child start (`drive.ts`). An
 * adapter asks through {@link GrokVersionGate.fresh}, which runs the same probe
 * and keeps its answer for the roster; this is the direct form for a caller
 * without a gate. Grok self-updates in
 * place, so a write-capable ACP child must never be opened on an answer read
 * before the binary changed under us; `test-grok-identity` pins "every lazy
 * child start revalidates the native version and revokes ownership on drift".
 *
 * The probe is asynchronous and bounded to one second.
 *
 * `grokChildEnv` above reduces how often drift happens; it does not remove the
 * need for this gate. A user can still update Grok themselves at any moment,
 * which is their right, so the answer has to stay re-read rather than cached.
 */
export async function grokBinaryMatchesVerifiedVersion(
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const invocation = resolveInvocation(command, { env });
  if (!invocation) return false;
  return probeGrokVersion(invocation, env);
}

async function probeGrokVersion(invocation: ResolvedInvocation, env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    const probe = await probeResolvedInvocation(invocation, ['--version'], {
      // Suppressed here too. `--version` was measured NOT to trigger an update,
      // but that is a property of one release of an updater we do not control,
      // and this probe runs on every Drive-eligibility question. `drive.ts`
      // already wraps the identical probe; leaving this one bare made the two
      // call sites disagree for no reason a reader could recover.
      env: grokChildEnv(env),
      timeout: 1_000,
      maxBuffer: 64 * 1024,
    });
    return !probe.error
      && probe.status === 0
      && grokVersionAllowsDrive(
        reportedProductVersion(`${probe.stdout}\n${probe.stderr}`, ['grok']));
  } catch {
    // Spawning can throw outright — EMFILE, EAGAIN, EACCES on the resolved
    // path. Fail closed on the version rather than letting it escape into a
    // discovery leg, where an uncaught throw empties the whole lane.
    return false;
  }
}

/**
 * The identity of the file `resolveInvocation` landed on: path, device, inode,
 * size, mtime and ctime. An in-place self-update rewrites the file (ctime moves,
 * and with it mtime) or renames a new one over it (new inode); no installer can
 * set ctime back. So a binary that changed is never served an older answer.
 */
function invocationIdentity(invocation: ResolvedInvocation): string | undefined {
  try {
    const stat = statSync(invocation.originalPath);
    return [invocation.originalPath, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('\0');
  } catch {
    return undefined;
  }
}

/**
 * The version gate for one adapter: fresh for every mutable decision, cached for
 * the roster and for create availability.
 *
 * Discovery asked {@link grokBinaryMatchesVerifiedVersion} on every sweep, about a
 * second of `grok --version` each time, for an answer that only decides how a
 * row describes Drive, and the agent list asked it again for create
 * availability. {@link forRoster} keeps that answer per executable
 * identity ({@link GROK_VERSION_SUCCESS_TTL_MS}, failures
 * {@link GROK_VERSION_FAILURE_TTL_MS}) and shares one probe between concurrent
 * callers. {@link fresh} always asks the binary, and what it learns replaces the
 * roster's answer for that identity, so a refusal a Create or Resume just met is
 * what the next row shows too.
 */
export class GrokVersionGate {
  private cached?: { key: string; allowed: boolean; expiresAt: number };
  private inFlight?: { key: string; allowed: Promise<boolean> };

  constructor(
    private readonly command: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly now: () => number,
  ) {}

  /** Asked of the binary now; never served from the cache. */
  async fresh(): Promise<boolean> {
    const invocation = resolveInvocation(this.command, { env: this.env });
    if (!invocation) return false;
    const key = invocationIdentity(invocation);
    const allowed = await probeGrokVersion(invocation, this.env);
    if (key !== undefined) this.remember(key, allowed);
    return allowed;
  }

  /** The roster's answer: cached per executable identity, one probe for concurrent callers. */
  async forRoster(): Promise<boolean> {
    const invocation = resolveInvocation(this.command, { env: this.env });
    if (!invocation) return false;
    const key = invocationIdentity(invocation);
    // No identity, nothing to tie an answer to: asked now, as before.
    if (key === undefined) return probeGrokVersion(invocation, this.env);
    const cached = this.cached;
    if (cached?.key === key && cached.expiresAt > this.now()) return cached.allowed;
    const running = this.inFlight;
    if (running?.key === key) return running.allowed;
    const flight: { key: string; allowed: Promise<boolean> } = {
      key,
      allowed: probeGrokVersion(invocation, this.env).then((allowed) => {
        this.remember(key, allowed);
        return allowed;
      }).finally(() => {
        if (this.inFlight === flight) this.inFlight = undefined;
      }),
    };
    this.inFlight = flight;
    return flight.allowed;
  }

  private remember(key: string, allowed: boolean): void {
    this.cached = {
      key,
      allowed,
      expiresAt: this.now() + (allowed ? GROK_VERSION_SUCCESS_TTL_MS : GROK_VERSION_FAILURE_TTL_MS),
    };
  }
}
