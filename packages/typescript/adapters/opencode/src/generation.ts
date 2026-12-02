import { probeResolvedInvocation, resolveInvocation, type ResolvedInvocation } from '@cosyncing/adapter-api';
import { statSync } from 'node:fs';
import { OPENCODE_V2_MINIMUM_VERSION } from './v2/registration.ts';

export interface OpencodeGeneration {
  kind: 'v1' | 'v2' | 'future' | 'unparsable' | 'absent';
  version?: string;
  executable?: string;
}

/** OpenCode 1 prints a bare `1.18.16`; the installed OpenCode 2 binary prints `opencode v2.1.4`. */
export function normalizeOpencodeVersion(raw: string): string {
  return raw.match(/\b[vV]?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/)?.[1] ?? raw.trim().split(/\s+/)[0] ?? '';
}

/** Disable in-place updates only for children cosyncing starts. */
export function opencodeChildEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return { ...env, OPENCODE_DISABLE_AUTOUPDATE: '1' };
}

/** How long `opencode --version` may run before it is killed and counted as a failed probe. */
export const OPENCODE_VERSION_PROBE_TIMEOUT_MS = 3_000;
/** How long a failed or timed-out probe is remembered before a reader probes again. */
export const OPENCODE_VERSION_FAILURE_RETRY_MS = 60_000;

type GenerationProbe = { result: OpencodeGeneration; retryAt?: number };
/** Finished probes by binary identity (path, inode, size, mtime, ctime). */
const cache = new Map<string, GenerationProbe>();
/** The last finished probe per resolved path, whatever its identity was then. */
const latestByPath = new Map<string, GenerationProbe>();
/** One running probe per binary identity; every caller that needs it awaits the same one. */
const inflight = new Map<string, Promise<GenerationProbe>>();

interface ProbeTarget {
  invocation: ResolvedInvocation;
  executable: string;
  identity?: string;
}

function probeTarget(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, command: string): ProbeTarget | undefined {
  const invocation = resolveInvocation(command, { env, platform });
  if (!invocation) return undefined;
  const executable = invocation.originalPath;
  try {
    const stat = statSync(executable);
    return { invocation, executable, identity: `${executable}\0${stat.ino}\0${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}` };
  } catch {
    // An unstatable executable is probed without caching.
    return { invocation, executable };
  }
}

function remembered(target: ProbeTarget, ignoreFailedCache: boolean): GenerationProbe | undefined {
  const probe = target.identity ? cache.get(target.identity) : undefined;
  if (probe && (probe.retryAt === undefined || (!ignoreFailedCache && Date.now() < probe.retryAt))) return probe;
  return undefined;
}

function sharedProbe(target: ProbeTarget, env: NodeJS.ProcessEnv): Promise<GenerationProbe> {
  const key = target.identity ?? `\0${target.executable}`;
  const running = inflight.get(key);
  if (running) return running;
  const promise = runProbe(target, env).finally(() => {
    if (inflight.get(key) === promise) inflight.delete(key);
  });
  inflight.set(key, promise);
  return promise;
}

async function runProbe(target: ProbeTarget, env: NodeJS.ProcessEnv): Promise<GenerationProbe> {
  let version: string | undefined;
  let succeeded = false;
  try {
    // Asynchronous, killed at the timeout: a slow or hung binary never holds the event loop.
    const probe = await probeResolvedInvocation(target.invocation, ['--version'], {
      env: opencodeChildEnv(env), timeout: OPENCODE_VERSION_PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024,
    });
    if (!probe.error && probe.status === 0) {
      version = normalizeOpencodeVersion(probe.stdout) || undefined;
      succeeded = true;
    }
  } catch { /* A failed or hung probe preserves the historical unknown-version behavior. */ }
  const major = version?.match(/^(\d+)\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/)?.[1];
  const kind = major === '1' ? 'v1' : major === '2' ? 'v2' : major && Number(major) >= 3 ? 'future' : 'unparsable';
  const result: OpencodeGeneration = { kind, executable: target.executable, ...(version ? { version } : {}) };
  const finished: GenerationProbe = { result, ...(!succeeded ? { retryAt: Date.now() + OPENCODE_VERSION_FAILURE_RETRY_MS } : {}) };
  if (target.identity) {
    cache.set(target.identity, finished);
    while (cache.size > 64) cache.delete(cache.keys().next().value!);
  }
  latestByPath.delete(target.executable);
  latestByPath.set(target.executable, finished);
  while (latestByPath.size > 64) latestByPath.delete(latestByPath.keys().next().value!);
  return finished;
}

async function readOpencodeGeneration(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  command: string,
  ignoreFailedCache = false,
): Promise<GenerationProbe> {
  const target = probeTarget(env, platform, command);
  if (!target) return { result: { kind: 'absent' } };
  return remembered(target, ignoreFailedCache) ?? sharedProbe(target, env);
}

/** Stat on every use so a replacement binary is noticed before any lifecycle or CLI action.
 * Successful probes, including unknown output, have no expiry. Failed probes retry after one
 * minute so a transient first-exec failure cannot hide the installed generation indefinitely.
 * Unknown output retains the historical V1 path; it must not become a new version floor.
 * Concurrent readers of one binary share one probe. */
export async function opencodeGeneration(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  command = 'opencode',
): Promise<OpencodeGeneration> {
  return (await readOpencodeGeneration(env, platform, command)).result;
}

/** Retry a failed probe once at a launch boundary, including failures cached by a reader.
 * A second failure keeps the historical V1 fallback; successful unknown output is conclusive. */
export async function opencodeGenerationForLaunch(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  command = 'opencode',
): Promise<OpencodeGeneration> {
  const probe = await readOpencodeGeneration(env, platform, command);
  return probe.retryAt === undefined ? probe.result : (await readOpencodeGeneration(env, platform, command, true)).result;
}

/** For a reader that cannot wait: the remembered answer for the binary as it is now. When that
 * binary has not been probed yet, or its failure is due a retry, the probe starts in the background
 * and this returns the last answer for the same path, or undefined when there is none. */
export function cachedOpencodeGeneration(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  command = 'opencode',
): OpencodeGeneration | undefined {
  const target = probeTarget(env, platform, command);
  if (!target) return { kind: 'absent' };
  const hit = remembered(target, false);
  if (hit) return hit.result;
  void sharedProbe(target, env);
  return latestByPath.get(target.executable)?.result;
}

export function opencodeAllowsV1(generation: OpencodeGeneration): boolean {
  // Missing/unknown binaries keep the historical V1 read and missing-CLI behavior.
  return generation.kind !== 'v2' && generation.kind !== 'future';
}

/** Also shown while the binding is unusable (below the floor, a future major, credentials), so it
 *  names what lists the session again rather than promising that any running service does. */
export const OPENCODE_V1_READ_ONLY_REASON = `The installed OpenCode is no longer OpenCode 1, so this stored OpenCode 1 session is read-only. OpenCode ${OPENCODE_V2_MINIMUM_VERSION} or newer, with its service running, lists it again once it has imported it.`;
