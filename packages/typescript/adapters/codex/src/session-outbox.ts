/**
 * Exact-session file delivery for Codex threads this broker configures.
 *
 * Codex has no callable delivery tool, and a driven thread usually runs inside the managed
 * app-server daemon that hosts many threads, so a process environment variable is not per-session.
 * What IS per-thread is the `config` a `thread/start` or a cold `thread/resume` carries: its
 * `shell_environment_policy.set` leaf reaches every shell command that thread runs, and no other
 * thread's (captured on 0.175.0: a second thread on the same server saw nothing, the owner's own
 * `set` entries survived the leaf, and an explicit model selection was unchanged).
 *
 * The value is fixed for as long as the thread stays loaded: a `thread/resume` of an already-loaded
 * thread ignores a new `config` (same capture). So one capability is remembered per thread for this
 * broker process, re-activated when the app returns to a thread that stayed loaded, and offered to a
 * cold load again. A thread loaded without it (a terminal started it, or a previous broker process
 * configured it) has no capability: its shell sees no variable, or one whose directory is gone.
 */

/** The variable every shell command of a configured thread reads its capability from. */
export const CODEX_SESSION_OUTBOX_ENV = 'COSYNCING_SESSION_OUTBOX';

/** Dotted, so only this leaf is set and the owner's own `shell_environment_policy` is untouched. */
export const CODEX_SESSION_OUTBOX_CONFIG_KEY = `shell_environment_policy.set.${CODEX_SESSION_OUTBOX_ENV}`;

/** One capability, as the broker's session-outbox dispatcher issues it. */
export interface CodexSessionOutboxCapability {
  readonly directory: string;
  /** Accept files for `owner`, the connection object the broker publishes. */
  activate(owner: object): boolean;
  /** Stop accepting for `owner` and remove the directory; a no-op for any other owner. */
  deactivate(owner: object): void;
  dispose(): void;
}

export interface CodexSessionOutboxIssuer {
  issue(request: { tool: string; nativeSessionId: string; cwd: string }): CodexSessionOutboxCapability | undefined;
}

/** A thread `config` carrying the capability, merged over whatever override the call already had. */
export function withCodexSessionOutbox(
  config: Record<string, unknown> | undefined,
  outbox: CodexSessionOutboxCapability | undefined,
): Record<string, unknown> | undefined {
  if (!outbox) return config;
  return { ...(config ?? {}), [CODEX_SESSION_OUTBOX_CONFIG_KEY]: outbox.directory };
}

const MAX_REMEMBERED_THREADS = 128;

/** The capability each thread was configured with by this broker process, least recently used first. */
export class CodexSessionOutboxMemory {
  private readonly byThread = new Map<string, CodexSessionOutboxCapability>();

  constructor(private readonly issuer?: CodexSessionOutboxIssuer) {}

  /** A capability for a thread about to be created, before its id exists. */
  issueForCreate(cwd: string): CodexSessionOutboxCapability | undefined {
    return this.issuer?.issue({ tool: 'codex', nativeSessionId: 'thread-start', cwd });
  }

  /** The capability this thread was configured with; with `issue`, a new one for a cold load. */
  forThread(threadId: string, cwd: string | undefined, issue: boolean): CodexSessionOutboxCapability | undefined {
    const known = this.byThread.get(threadId);
    if (known) {
      this.byThread.delete(threadId);
      this.byThread.set(threadId, known);
      return known;
    }
    if (!issue || !cwd || !this.issuer) return undefined;
    const issued = this.issuer.issue({ tool: 'codex', nativeSessionId: threadId, cwd });
    if (issued) this.remember(threadId, issued);
    return issued;
  }

  remember(threadId: string, capability: CodexSessionOutboxCapability): void {
    const previous = this.byThread.get(threadId);
    if (previous && previous !== capability) previous.dispose();
    this.byThread.delete(threadId);
    this.byThread.set(threadId, capability);
    while (this.byThread.size > MAX_REMEMBERED_THREADS) {
      const [oldest, evicted] = this.byThread.entries().next().value as [string, CodexSessionOutboxCapability];
      this.byThread.delete(oldest);
      evicted.dispose();
    }
  }
}
