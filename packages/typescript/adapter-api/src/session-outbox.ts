/**
 * Exact-session file delivery: the shapes the broker's session-outbox dispatcher implements and an
 * adapter is handed. An agent process receives a capability's directory in
 * `COSYNCING_SESSION_OUTBOX`; a file renamed into it is delivered to that one session.
 */

/** What an adapter names when it asks for a capability. */
export interface SessionOutboxRequest {
  tool: string;
  nativeSessionId: string;
  cwd: string;
}

/** One per-session capability. The directory never changes for the life of the capability. */
export interface SessionOutboxCapability {
  /** Absolute capability directory, the value the agent process receives. */
  readonly directory: string;
  /** Start accepting files for `owner`: the exact connection object the hub publishes. Coming back
   *  from inactive discards whatever was written meanwhile. False when the directory is unusable. */
  activate(owner: object): boolean;
  /** Stop accepting for `owner` and remove the directory. A no-op when another owner holds it. */
  deactivate(owner: object): void;
  /** Deactivate for good and forget the capability. */
  dispose(): void;
}

/** What an adapter is handed: the only way to obtain a capability. Absent means delivery is not wired. */
export interface SessionOutboxIssuer {
  issue(request: SessionOutboxRequest): SessionOutboxCapability | undefined;
}
