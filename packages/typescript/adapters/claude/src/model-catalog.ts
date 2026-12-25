/**
 * The model list Claude Code itself offers, asked without running a turn.
 *
 * A `claude -p` stream-json child answers an `initialize` control request with `models`: every entry
 * its own `/model` picker would show for this account and these settings, older models included, each
 * with the concrete id it resolves to (measured on 2.1.354: about 0.2 s, no turn, no transcript).
 *
 * The user's settings stay loaded, since `availableModels` narrows the list, but hooks are switched off:
 * a SessionStart hook otherwise fires on every query.
 */
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolveInvocation, spawnResolvedInvocation, terminateHostProcessTree } from '@cosyncing/adapter-api';

export interface ClaudeCatalogModel {
  /** What `--model` and `set_model` take: an alias (`opus`) or a concrete id. */
  value: string;
  /** The concrete id `value` runs today, when Claude named one. */
  resolvedModel?: string;
  displayName?: string;
  /** The accepted effort levels; empty when the model takes none. */
  efforts: string[];
  /** Whether Claude offers fast mode for it to this account. */
  fast?: true;
}

export interface ClaudeModelQuery {
  bin: string;
  configDir: string;
  env: NodeJS.ProcessEnv;
}

const REQUEST_ID = 'cosyncing-models';
const MAX_MODELS = 64;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const TTL_MS = 30 * 60_000;
const RETRY_MS = 5 * 60_000;
/** How long a caller waits. A slower host's answer still fills the cache for the next caller. */
const WAIT_MS = 8_000;
const PROBE_TIMEOUT_MS = 30_000;
/** Model ids reach a command line and a `/model` command, so only id-shaped values are accepted. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,199}$/;
const EFFORT = /^[a-z][a-z0-9_-]{0,31}$/;

export const CLAUDE_MODEL_QUERY_ARGS: readonly string[] = [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--no-session-persistence', '--strict-mcp-config', '--settings', '{"disableAllHooks":true,"fastMode":true}',
];

/**
 * Read the `models` of an `initialize` answer. Undefined when it holds no usable entry.
 *
 * The query asks for fast mode, which no turn uses, because Claude otherwise answers only that nobody
 * asked for it. A reason beside the models then means it cannot serve fast mode here at all: another
 * provider, or a setting. An account without usage credits is not known yet, and gives none.
 */
export function parseClaudeModels(raw: unknown, fastModeDisabledReason?: unknown): ClaudeCatalogModel[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const fastMode = !fastModeDisabledReason || fastModeDisabledReason === 'pending';
  const out: ClaudeCatalogModel[] = [];
  const seen = new Set<string>();
  for (const entry of raw.slice(0, MAX_MODELS)) {
    const value = entry?.value;
    if (typeof value !== 'string' || !MODEL_ID.test(value) || seen.has(value)) continue;
    seen.add(value);
    const resolved = entry.resolvedModel;
    const name = typeof entry.displayName === 'string' ? entry.displayName.trim().slice(0, 80) : '';
    out.push({
      value,
      ...(typeof resolved === 'string' && MODEL_ID.test(resolved) ? { resolvedModel: resolved } : {}),
      ...(name ? { displayName: name } : {}),
      efforts: entry.supportsEffort === true && Array.isArray(entry.supportedEffortLevels)
        ? entry.supportedEffortLevels.filter((level: unknown): level is string => typeof level === 'string' && EFFORT.test(level)).slice(0, 16)
        : [],
      ...(fastMode && entry.supportsFastMode === true ? { fast: true as const } : {}),
    });
  }
  return out.length ? out : undefined;
}

/** One query. Resolves undefined on every failure; never rejects. */
function queryModels({ bin, env }: ClaudeModelQuery): Promise<ClaudeCatalogModel[] | undefined> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawnResolvedInvocation>;
    try {
      const invocation = resolveInvocation(bin, { env, platform: process.platform });
      if (!invocation) return resolve(undefined);
      child = spawnResolvedInvocation(invocation, CLAUDE_MODEL_QUERY_ARGS, {
        cwd: homedir(),
        env,
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      return resolve(undefined);
    }
    // The child outlives its answer while it shuts down, so the kill timer runs until it is gone.
    const timer = setTimeout(() => {
      if (child.pid && child.exitCode === null && child.signalCode === null) terminateHostProcessTree(child.pid, true);
      resolve(undefined);
    }, PROBE_TIMEOUT_MS);
    timer.unref?.();
    let buffer = '';
    let bytes = 0;
    let done = false;
    const answer = (models: ClaudeCatalogModel[] | undefined): void => {
      done = true;
      buffer = '';
      resolve(models);
    };
    const readLine = (line: string): void => {
      if (done || !line.includes(REQUEST_ID)) return;
      try {
        const frame = JSON.parse(line);
        if (frame?.type !== 'control_response' || frame.response?.request_id !== REQUEST_ID) return;
        const { models, fast_mode_disabled_reason: reason } = frame.response.response ?? {};
        answer(frame.response.subtype === 'success' ? parseClaudeModels(models, reason) : undefined);
      } catch {
        // Not a frame: the answer may still follow.
      }
    };
    const decoder = new TextDecoder();
    child.stdout?.on('data', (chunk: Buffer) => {
      if (done) return;
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) {
        answer(undefined);
        if (child.pid) terminateHostProcessTree(child.pid, true);
        return;
      }
      buffer += decoder.decode(chunk, { stream: true });
      let newline: number;
      while (!done && (newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        readLine(line);
      }
    });
    child.on('error', () => {
      clearTimeout(timer);
      answer(undefined);
    });
    child.on('close', () => {
      clearTimeout(timer);
      if (!done) readLine(buffer);
      if (!done) answer(undefined);
    });
    // A child that exits without reading makes the write fail; `close` settles the query.
    child.stdin?.on('error', () => {});
    child.stdin?.end(`${JSON.stringify({ type: 'control_request', request_id: REQUEST_ID, request: { subtype: 'initialize' } })}\n`);
  });
}

/** Changes when Claude Code is updated: its launcher points at another file, or the file is replaced. */
function binaryStamp(bin: string): string {
  try {
    const path = realpathSync(bin);
    const stat = statSync(path);
    return `${path}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return bin;
  }
}

interface CatalogState {
  models?: ClaudeCatalogModel[];
  stamp?: string;
  /** When the next query is due. */
  dueAt: number;
  inFlight?: Promise<void>;
}

const states = new Map<string, CatalogState>();

/**
 * The models Claude offers, or undefined when it has never said. A list within its lifetime is served
 * as it is; an expired one is served while a new one is fetched. The first read, and the first after
 * Claude Code changed on disk, waits for the answer.
 */
export async function claudeModelCatalog(query: ClaudeModelQuery): Promise<ClaudeCatalogModel[] | undefined> {
  const key = `${query.bin}\0${query.configDir}`;
  let state = states.get(key);
  if (!state) states.set(key, state = { dueAt: 0 });
  const held = state;
  const stamp = binaryStamp(query.bin);
  const changed = held.stamp !== stamp;
  if (!held.inFlight && (changed || Date.now() >= held.dueAt)) {
    held.stamp = stamp;
    held.inFlight = queryModels(query).then((models) => {
      if (models) held.models = models;
      held.dueAt = Date.now() + (models ? TTL_MS : RETRY_MS);
      held.inFlight = undefined;
    });
  }
  if (held.inFlight && (changed || !held.models)) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([held.inFlight, new Promise<void>((resolve) => { timer = setTimeout(resolve, WAIT_MS); })]);
    clearTimeout(timer);
  }
  return held.models;
}
