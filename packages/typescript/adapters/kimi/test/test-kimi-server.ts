/**
 * The server boundary: the CLOSED write surface, the instance registry, the
 * identity gate, and the adapter paths that consume a resolved server.
 *
 * The posture rests on the write set being closed by construction rather than
 * by convention, so the first block asserts it structurally — over both class
 * surfaces and over the source text — rather than by "we did not call it": the
 * shared HTTP door names only GET, the one write door exposes exactly eleven
 * named POST operations with no generic post, no other adapter source names a
 * mutating verb, and the socket's frame set excludes every mutating frame. The
 * rest asserts the gate fails CLOSED: no live server, several live servers, an
 * unreachable `/meta`, unreadable metadata, a disabled token gate, a record that
 * cannot be bound, a start time outside the binding window, and a version the
 * record contradicts all refuse, on every consuming path rather than on some of
 * them — while the CAPTURED registry record paired with the CAPTURED `/meta`
 * resolves, which is the case a synthesized fixture once hid. A newly observed
 * generation that binds is ADOPTED on the very next call, never refused first;
 * that is asserted too, because the absence of a pin is a decision, not an
 * omission.
 *
 * Runs against a fake server replaying SANITIZED CAPTURES from a real Kimi Code
 * 0.35.0 `kimi web` instance (fixtures/kimi-0.35.0.json). No Kimi process, no
 * model, no network beyond loopback.
 *
 *   bun run packages/typescript/adapters/kimi/test/test-kimi-server.ts   (exit 0 = all pass)
 */
export {};
import { KimiAdapter } from '../src/index.ts';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import {
  KimiReadOnlyHttp,
  KIMI_DEFAULT_PORT,
  KIMI_INSTANCE_SCAN_MAX_FILES,
  KIMI_READ_ONLY_WS_FRAMES,
  KIMI_STARTUP_BINDING_WINDOW_MS,
  boundedDirectoryListing,
  decodeKimiInstanceRecord,
  isKimiReadOnlyWsFrame,
  kimiInstancesDirectory,
  kimiServerTokenPath,
  readBoundedText,
  resolveKimiHome,
  resolveVerifiedInstance,
  scanKimiInstances,
  type KimiInstanceScan,
} from '../src/server.ts';
import { KIMI_WS_FRAME_MAX_BYTES, type KimiSocketLike } from '../src/observe.ts';
import {
  KIMI_IDEMPOTENT_WRITE_CODES,
  KIMI_SESSION_LOCKED_CODE,
  KimiDriveHttp,
  isKimiIdempotentWriteCode,
  isKimiWriteError,
  type KimiPromptSubmissionBody,
} from '../src/drive-http.ts';
import { KimiKapHub } from '../src/kap.ts';
import {
  KIMI_AGENT_STATE_EVENT,
  KIMI_BACKGROUND_TASKS_EVENT,
  createKimiMappingState,
  mapKimiApprovalRequest,
  mapKimiBackgroundTask,
  mapKimiCreatedSession,
  mapKimiMessagePage,
  mapKimiModelCatalog,
  mapKimiQuestionRequest,
  mapKimiSessionPage,
  mapKimiSessionStatus,
  mapKimiTurnFailure,
  mapKimiWorkChanged,
  type KimiMappedRow,
  type KimiMessagePage,
  type KimiV1Session,
  type KimiV2SessionPage,
} from '../src/mapping.ts';
import type { AgentMessage } from '@cosyncing/adapter-api';
import { isOwnershipConflictError, isSessionCreateTemporarilyUnavailableError } from '@cosyncing/adapter-api';
import {
  KIMI_ACTIVE_GAP_CAP_MS,
  KIMI_ACTIVE_TIME_METHOD,
  activeIntervals,
  activeTimeAccount,
  mergedIntervalMs,
} from '../src/timing.ts';
import {
  KIMI_WIRE_MAX_LINE_BYTES,
  KIMI_WIRE_TAIL_CAP_BYTES,
  KIMI_WIRE_TICK_CAP_BYTES,
  KIMI_WIRE_WORKSPACE_SCAN_MAX,
  KimiWireTail,
  defaultKimiWireIo,
  locateKimiWireStreams,
  type KimiWireIo,
} from '../src/usage.ts';

const FIXTURE = await Bun.file(new URL('./fixtures/kimi-0.35.0.json', import.meta.url)).json() as {
  kimiVersion: string;
  sessionId: string;
  rest: Record<string, { code: number; msg: string; data: unknown }>;
  instanceRecord: Record<string, unknown>;
};

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

/**
 * A registry record and the `/api/v1/meta` body that BINDS to it, for the blocks
 * below whose subject is not identity — tokens, transports, reverification.
 *
 * Both sides come from one start time, so they agree the way a real host's do,
 * and the two ids stay DIFFERENT, as upstream mints them. Passing the gate is a
 * precondition of those blocks, not their subject; what matters is that they buy
 * it with a REALISTIC pair rather than by making an identity comparison true by
 * construction. See section 3 for what that cost the last time.
 */
const BOUND_STARTED_AT = 1_786_657_461_604;
function boundInstance(serverId: string, baseUrl: string, port: number) {
  return { baseUrl, port, pid: 4242, serverId, hostVersion: FIXTURE.kimiVersion, startedAt: BOUND_STARTED_AT };
}
function boundMeta(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    server_version: FIXTURE.kimiVersion,
    server_id: 'api-generation-id',
    started_at: new Date(BOUND_STARTED_AT + 200).toISOString(),
    capabilities: { websocket: true },
    dangerous_bypass_auth: false,
    ...extra,
  };
}

// ── 1. Read-only guarantee (structural) ─────────────────────────────────────

{
  const surface = new Set<string>();
  for (
    let proto: object | null = KimiReadOnlyHttp.prototype;
    proto && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto) as object | null
  ) {
    for (const key of Object.getOwnPropertyNames(proto)) surface.add(key);
  }
  surface.delete('constructor');
  const mutating = [...surface].filter((name) =>
    /^(post|put|patch|delete|send|write|mutate|request|fetch)/i.test(name));
  check('http helper exposes no mutating operation', mutating.length === 0, [...surface].sort().join(','));

  const source = await Bun.file(new URL('../src/server.ts', import.meta.url)).text();
  const verbs = source.match(/method:\s*'([A-Z]+)'/g) ?? [];
  check(
    'http helper names only the GET method',
    verbs.length > 0 && verbs.every((verb) => verb.includes("'GET'")),
    verbs.join(' '),
  );

  // `drive-http.ts` is deliberately NOT in this list — it is the one file
  // allowed to name POST. Every other source, including the drive CONNECTION,
  // must reach a write only by calling one of that file's eleven named methods.
  const adapterSources = [
    'index.ts', 'implementation.ts', 'observe.ts', 'mapping.ts', 'diagnostics.ts',
    'drive.ts', 'usage.ts', 'timing.ts', 'server.ts', 'kap.ts',
  ];
  let strayVerb = '';
  for (const name of adapterSources) {
    const text = await Bun.file(new URL(`../src/${name}`, import.meta.url)).text();
    if (/method:\s*'(POST|PUT|PATCH|DELETE)'/.test(text)) strayVerb = name;
  }
  check('no adapter source outside the write door names a mutating HTTP verb', strayVerb === '', strayVerb);

  // ── The write door, allowlisted by construction ──────────────────────────
  //
  // The mirror of the read door's proof. `KimiDriveHttp` can write, so what has
  // to be provable is that the set of writes is CLOSED: eleven named operations,
  // no generic `post(path, body)`, and no other exported way to reach the
  // transport. A twelfth write must cost a twelfth method, in review.
  {
    const surface = new Set<string>();
    for (
      let proto: object | null = KimiDriveHttp.prototype;
      proto && proto !== Object.prototype;
      proto = Object.getPrototypeOf(proto) as object | null
    ) {
      for (const key of Object.getOwnPropertyNames(proto)) surface.add(key);
    }
    surface.delete('constructor');
    surface.delete('origin');
    const expected = [
      'abortSession', 'activateSkill', 'answerQuestion', 'controlGoal',
      'createSession', 'dismissQuestion', 'renameSession', 'resolveApproval',
      'setPlanMode', 'submitPrompt', 'uploadFile',
    ];
    check('the write door exposes exactly the eleven allowlisted operations',
      [...surface].sort().join(',') === expected.join(','),
      [...surface].sort().join(','));

    const driveSource = await Bun.file(new URL('../src/drive-http.ts', import.meta.url)).text();
    const verbs = driveSource.match(/method:\s*'([A-Z]+)'/g) ?? [];
    check('the write door names only the POST method',
      verbs.length > 0 && verbs.every((verb) => verb.includes("'POST'")),
      verbs.join(' '));
    // The transport itself is `private`, which TypeScript erases — so the
    // guarantee that matters at runtime is that nothing exports it and the
    // prototype surface above does not carry it.
    check('the write door exports no generic post/request escape hatch',
      !/export\s+(async\s+)?function\s+(post|request|send|fetchJson)/.test(driveSource)
        && !surface.has('post') && !surface.has('request'),
      [...surface].sort().join(','));
    check('the idempotent write codes are the three success-shaped envelopes',
      KIMI_IDEMPOTENT_WRITE_CODES.join(',') === '40902,40903,40909'
        && isKimiIdempotentWriteCode(40902) && isKimiIdempotentWriteCode(40909)
        && !isKimiIdempotentWriteCode(40401),
      KIMI_IDEMPOTENT_WRITE_CODES.join(','));
  }

  check(
    'read-only ws frame set excludes mutating control frames',
    !KIMI_READ_ONLY_WS_FRAMES.some((frame) => /abort|terminal_|prompt/.test(frame))
      && !isKimiReadOnlyWsFrame('abort')
      && !isKimiReadOnlyWsFrame('terminal_input'),
    KIMI_READ_ONLY_WS_FRAMES.join(','),
  );
}

// ── 2. Home + instance registry ─────────────────────────────────────────────

{
  check(
    'KIMI_CODE_HOME overrides the default home',
    resolveKimiHome({ KIMI_CODE_HOME: '/custom/home' }, '/fixture/home') === '/custom/home'
      && resolveKimiHome({}, '/fixture/home') === '/fixture/home/.kimi-code',
  );

  // The home an adapter resolves for itself must never be RELATIVE.
  //
  // `resolveKimiHome` is total over whatever home directory it is handed, so the
  // defect this guards was one level up: the constructor sourced that directory
  // from `HOME` alone, which is a POSIX variable Windows does not set, and the
  // empty-string fallback turned every derived path — instance registry, server
  // token, session store — into a path resolved against the broker's working
  // directory. A native Windows Phase 6 run measured exactly that: a
  // default-constructed adapter reporting `.kimi-code` as its home.
  //
  // The assertion is "absolute", not "equals some expected path", because the
  // right answer differs per platform and per environment; what must hold
  // everywhere is that no environment produces a relative one.
  {
    const homeOf = async (env: Record<string, string | undefined>): Promise<string | undefined> =>
      (await new KimiAdapter({ env }).describeManagedHost())?.identityKey;
    const posixOnly = await homeOf({ HOME: '/fixture/home' });
    const windowsOnly = await homeOf({ USERPROFILE: 'C:\\Users\\fixture' });
    const neither = await homeOf({});
    check(
      'an adapter resolves an absolute home from HOME, from USERPROFILE, and from neither',
      posixOnly === '/fixture/home/.kimi-code'
        && windowsOnly === join('C:\\Users\\fixture', '.kimi-code')
        && typeof neither === 'string' && neither.length > 0 && isAbsolute(neither),
      `${posixOnly} | ${windowsOnly} | ${neither}`,
    );

    // The launch must NAME the home the descriptor is scoped to.
    //
    // Inheriting it was enough only while the adapter's environment and the
    // broker's were the same object, which `managedHostIdentity` exists to say
    // they need not be. A child that resolved a different home registers where
    // this broker never looks, so `isAvailable` polls an empty registry while a
    // perfectly healthy server heartbeats elsewhere — and the start is abandoned
    // as `host-not-ready-in-time`. A native Windows Phase 6 run measured that:
    // 105 seconds of a live, heartbeating `kimi web` reported as a host that
    // never became ready.
    const described = await new KimiAdapter({
      env: { KIMI_CODE_HOME: '/custom/home', PATH: process.env.PATH },
      homeDir: '/fixture/home',
      resolveExecutable: (command: string) => (command === 'kimi' ? '/usr/bin/kimi' : undefined),
    }).describeManagedHost();
    check(
      'the managed-host launch names the home the descriptor is scoped to',
      described?.identityKey === '/custom/home'
        && described?.launch?.env?.KIMI_CODE_HOME === '/custom/home',
      `${described?.identityKey} | ${described?.launch?.env?.KIMI_CODE_HOME}`,
    );
    // A native Kimi Code swaps in an automatically staged update at the start of
    // EVERY invocation, `kimi web` included. Without its own opt-out, the
    // broker's start would be the step that moves the managed host to 2.x.
    check(
      'the managed-host launch carries Kimi Code\'s own update opt-out',
      described?.launch?.env?.KIMI_CODE_NO_AUTO_UPDATE === '1'
        && described.launch.args.join(' ') === 'web --no-open',
      JSON.stringify(described?.launch),
    );
  }

  // Ports are derived from the adapter's own constant rather than written as
  // literals: this suite binds nothing on them, and a literal `host:port` reads
  // to the suite-isolation audit as a fixed listen port, which would hold an
  // otherwise parallel-safe suite out of the parallel group.
  const livePort = KIMI_DEFAULT_PORT;
  const live = { server_id: 's1', pid: 10, host: '127.0.0.1', port: livePort };
  const dead = { server_id: 's2', pid: 11, host: '127.0.0.1', port: livePort + 1 };
  const remote = { server_id: 's3', pid: 12, host: '10.0.0.4', port: livePort + 2 };
  const records: Record<string, unknown> = {
    'live.json': live,
    'dead.json': dead,
    'remote.json': remote,
    'garbage.json': { server_id: 's4' },
    'ignored.txt': live,
  };
  const scan = scanKimiInstances('/h', {
    listFiles: () => ({ names: Object.keys(records), truncated: false }),
    readJson: (path) => records[path.slice(path.lastIndexOf('/') + 1)],
    pidAlive: (pid) => pid !== 11,
  });
  check('dead-pid instance records are filtered', scan.stale === 1, `stale=${scan.stale}`);
  check('non-loopback + malformed records are refused', scan.invalid === 2, `invalid=${scan.invalid}`);
  check(
    'one live loopback instance yields a base url',
    scan.live.length === 1 && scan.live[0]?.baseUrl === `http://127.0.0.1:${livePort}`,
    scan.live[0]?.baseUrl ?? 'none',
  );
  check(
    'the real captured instance record decodes',
    decodeKimiInstanceRecord(FIXTURE.instanceRecord)?.port === 58911,
  );

  // The scan is BOUNDED even against an io that ignored its own bounding
  // duty: a registry stuffed with files costs at most
  // KIMI_INSTANCE_SCAN_MAX_FILES reads + probes, and the excess surfaces as
  // truncation — never as a silently chosen subset.
  const readPaths: string[] = [];
  const flooded = scanKimiInstances('/h', {
    listFiles: () => ({
      names: Array.from({ length: 200 }, (_unused, index) => `r${String(index).padStart(3, '0')}.json`),
      truncated: false,
    }),
    readJson: (path) => {
      readPaths.push(path);
      return { ...live, server_id: `s-${path}` };
    },
    pidAlive: () => false,
  });
  check('a flooded registry is examined only up to the file cap',
    readPaths.length === KIMI_INSTANCE_SCAN_MAX_FILES, `read=${readPaths.length}`);
  check('the defensive re-cap reports truncation', flooded.truncated === true);
  check('capped examination still classifies what it read',
    flooded.stale === KIMI_INSTANCE_SCAN_MAX_FILES, `stale=${flooded.stale}`);

  // THE HIDDEN-LIVE-INSTANCE CASE the bound must never mishandle: 33 records
  // where the 1st and the 33rd both describe live servers. The bounded io
  // surfaces 32 and reports truncation — and the scan must carry that
  // truncation so resolution refuses, because accepting record 1 as "the one
  // server" would talk to the wrong server with the user's token.
  const hidden = scanKimiInstances('/h', {
    listFiles: () => ({
      names: Array.from({ length: KIMI_INSTANCE_SCAN_MAX_FILES }, (_unused, index) => `r${String(index).padStart(3, '0')}.json`),
      truncated: true, // the 33rd record exists but was not enumerated
    }),
    readJson: (path) => (path.endsWith('r000.json') ? live : dead),
    pidAlive: (pid) => pid === live.pid,
  });
  check('a truncated registry scan carries the truncation', hidden.truncated === true,
    JSON.stringify({ live: hidden.live.length, truncated: hidden.truncated }));
  check('the one visible live server is still parsed', hidden.live.length === 1);

  // Bounded io helpers, against a real directory.
  const boundedRoot = mkdtempSync(join(tmpdir(), 'kimi-bounded-'));
  try {
    for (let index = 0; index < 40; index += 1) {
      writeFileSync(join(boundedRoot, `f${String(index).padStart(2, '0')}.json`), '{}');
    }
    const listed = boundedDirectoryListing(boundedRoot, 32);
    check('boundedDirectoryListing stops at the ceiling and reports truncation',
      listed.names.length === 32 && listed.truncated === true,
      `names=${listed.names.length} truncated=${listed.truncated}`);
    const exact = boundedDirectoryListing(boundedRoot, 40);
    check('a listing at exactly the ceiling is not truncated',
      exact.names.length === 40 && exact.truncated === false,
      `names=${exact.names.length} truncated=${exact.truncated}`);
    writeFileSync(join(boundedRoot, 'small.txt'), 'tiny');
    writeFileSync(join(boundedRoot, 'big.txt'), 'x'.repeat(10_000));
    check('readBoundedText returns a small file whole',
      readBoundedText(join(boundedRoot, 'small.txt'), 8_192) === 'tiny');
    let oversizedThrew = false;
    try {
      readBoundedText(join(boundedRoot, 'big.txt'), 8_192);
    } catch {
      oversizedThrew = true;
    }
    check('readBoundedText throws on an oversized file instead of reading it whole', oversizedThrew);

    // A byte ceiling bounds what a file COSTS, not how long opening one takes.
    // open(2) on a FIFO for read waits for a writer, so a FIFO dropped at
    // server.token or under instances/ would hang the broker's discovery path
    // with the ceiling fully intact. The reader must refuse anything that is
    // not a regular file, and refuse it promptly.
    const fifoPath = join(boundedRoot, 'waiting.json');
    let fifoMade = false;
    try {
      fifoMade = Bun.spawnSync(['mkfifo', fifoPath]).success;
    } catch {
      fifoMade = false;
    }
    if (fifoMade) {
      const startedAt = Date.now();
      let fifoThrew = false;
      try {
        readBoundedText(fifoPath, 8_192);
      } catch {
        fifoThrew = true;
      }
      const elapsed = Date.now() - startedAt;
      check('readBoundedText refuses a FIFO instead of waiting for a writer',
        fifoThrew && elapsed < 2_000, `threw=${fifoThrew} ms=${elapsed}`);
    } else {
      check('readBoundedText refuses a FIFO instead of waiting for a writer', true,
        'mkfifo unavailable');
    }

    // A symlink points wherever whoever dropped it chose, and the open must
    // refuse the path itself rather than resolve it.
    const linkPath = join(boundedRoot, 'link.txt');
    symlinkSync(join(boundedRoot, 'small.txt'), linkPath);
    let symlinkThrew = false;
    try {
      readBoundedText(linkPath, 8_192);
    } catch {
      symlinkThrew = true;
    }
    check('readBoundedText refuses a symlinked path rather than following it', symlinkThrew);
  } finally {
    rmSync(boundedRoot, { recursive: true, force: true });
  }

  // The same hazard end to end, on the path the broker actually walks: a FIFO
  // in the registry directory must be counted invalid, and must not hold up
  // the live records around it.
  const fifoHome = mkdtempSync(join(tmpdir(), 'kimi-fifo-home-'));
  try {
    const registry = kimiInstancesDirectory(fifoHome);
    mkdirSync(registry, { recursive: true });
    writeFileSync(join(registry, 'live.json'), JSON.stringify({
      server_id: 's-fifo-neighbour', pid: 4, host: '127.0.0.1', port: KIMI_DEFAULT_PORT,
    }));
    let registryFifo = false;
    try {
      registryFifo = Bun.spawnSync(['mkfifo', join(registry, 'x.json')]).success;
    } catch {
      registryFifo = false;
    }
    const scanned = scanKimiInstances(fifoHome, {
      listFiles: (directory) => boundedDirectoryListing(directory, KIMI_INSTANCE_SCAN_MAX_FILES),
      readJson: (path) => JSON.parse(readBoundedText(path, 8 * 1024)),
      pidAlive: () => true,
    });
    check('a FIFO in the registry is counted invalid without stalling the scan',
      !registryFifo || (scanned.invalid === 1 && scanned.live.length === 1),
      registryFifo
        ? `invalid=${scanned.invalid} live=${scanned.live.length}`
        : 'mkfifo unavailable');
  } finally {
    rmSync(fifoHome, { recursive: true, force: true });
  }
}

// ── 3. The identity gate, in isolation ──────────────────────────────────────
//
// Exercised directly here so its refusal reasons are pinned independently of
// how any one adapter path happens to translate them.
//
// EVERY instance here is decoded from the CAPTURED registry record and paired
// with the CAPTURED `/api/v1/meta`, exactly as upstream writes both. That is the
// point of this block, not a stylistic preference. The previous version of this
// suite built its instances by copying the meta `server_id` into a synthetic
// registry record, which made "registry id equals meta id" true by construction
// — so it proved the comparator and never once tested the premise. The premise
// was false: upstream mints the two ids with separate `ulid()` calls, so they
// never match on a real host, and the gate they justified rejected 100% of
// genuine Kimi servers until a live host proved it. A fixture that synthesizes
// either side of an identity check cannot fail that way. Do not reintroduce one.

{
  const record = decodeKimiInstanceRecord(FIXTURE.instanceRecord)!;
  const capturedMeta = FIXTURE.rest.meta!.data as Record<string, unknown>;
  const registryStartedAt = record.startedAt!;
  const metaStartedAtMs = Date.parse(capturedMeta.started_at as string);
  const instance = {
    baseUrl: `http://127.0.0.1:${record.port}`,
    port: record.port,
    pid: record.pid,
    serverId: record.serverId,
    hostVersion: record.hostVersion,
    startedAt: registryStartedAt,
  };

  // The captured pair, stated as the fact this suite rests on: two DIFFERENT
  // ids, one boot. If a future capture makes them equal, this fails loudly here
  // rather than quietly restoring the old false premise everywhere else.
  check('the captured registry id and the captured meta id DIFFER — siblings, not copies',
    record.serverId !== capturedMeta.server_id,
    `${record.serverId} vs ${String(capturedMeta.server_id)}`);
  check('the captured meta start follows the captured registry start, inside the binding window',
    metaStartedAtMs >= registryStartedAt
    && metaStartedAtMs - registryStartedAt <= KIMI_STARTUP_BINDING_WINDOW_MS,
    `${metaStartedAtMs - registryStartedAt}ms`);

  const gateClient = (patch?: (data: Record<string, unknown>) => Record<string, unknown>) => () =>
    new KimiReadOnlyHttp({
      baseUrl: instance.baseUrl,
      fetchImpl: async () => ({
        status: 200,
        text: async () => JSON.stringify({
          code: 0,
          msg: 'success',
          data: patch ? patch({ ...capturedMeta }) : capturedMeta,
          request_id: 'fixture',
        }),
      }),
    });
  const without = (key: string) => (data: Record<string, unknown>) => {
    delete data[key];
    return data;
  };

  // The refusal REASONS (none, incomplete, ambiguous, unreachable, auth-bypassed, unbindable, startup-mismatch,
  // version-mismatch) and the restart adoption are asserted at the product surface by e2e/adapters/kimi-host.test.ts.
  const one: KimiInstanceScan = { live: [instance], stale: 0, invalid: 0, truncated: false };
  // THE REGRESSION: the captured pair, unmodified, through the real gate.
  const matched = await resolveVerifiedInstance(one, gateClient());
  check('the CAPTURED registry record and the CAPTURED meta resolve — the shape a real host serves',
    matched.ok && matched.instance.serverId === record.serverId,
    matched.ok ? 'ok' : matched.reason);
  check('the resolution reports BOTH ids, unconflated, plus the version that answered',
    matched.ok
    && matched.identity.registryServerId === record.serverId
    && matched.identity.apiServerId === capturedMeta.server_id
    && matched.identity.apiServerId !== matched.identity.registryServerId
    && matched.identity.apiStartedAtMs === metaStartedAtMs
    && matched.identity.serverVersion === record.hostVersion);

  for (const field of ['server_id', 'server_version', 'started_at']) {
    const dropped = await resolveVerifiedInstance(one, gateClient(without(field)));
    check(`a /meta without ${field} refuses — unverifiable is not verified`,
      !dropped.ok && dropped.reason === 'metadata-invalid',
      dropped.ok ? 'resolved' : dropped.reason);
  }
  for (const [field, value] of [['server_id', 42], ['server_version', null], ['started_at', 'not-a-date']] as const) {
    const malformed = await resolveVerifiedInstance(one, gateClient((data) => ({ ...data, [field]: value })));
    check(`a malformed ${field} refuses`, !malformed.ok && malformed.reason === 'metadata-invalid');
  }

  // The FAIL-OPEN EDGES, both reached by malformed input rather than by an
  // attacker: a present-but-empty `host_version` must not decode into a record
  // that merely looks unversioned, and a missing `dangerous_bypass_auth` must
  // not read as "the token gate is on".
  check('a present-but-empty host_version invalidates the whole record, rather than dropping the field',
    decodeKimiInstanceRecord({ ...FIXTURE.instanceRecord, host_version: '' }) === undefined);
  check('a present-but-malformed started_at invalidates the whole record',
    decodeKimiInstanceRecord({ ...FIXTURE.instanceRecord, started_at: Number.NaN }) === undefined);
  const bypassNonBoolean = await resolveVerifiedInstance(one,
    gateClient((data) => ({ ...data, dangerous_bypass_auth: 'false' })));
  check('a non-boolean dangerous_bypass_auth refuses rather than being coerced',
    !bypassNonBoolean.ok && bypassNonBoolean.reason === 'metadata-invalid');

  // THE GAP BETWEEN THE TWO SUPPORTED RANGES, decided from the registry record
  // alone. Kimi Code 2.0.0 to 2.6.x replaced the 0.x local server protocol part
  // by part before KAP 1.0 settled it at 2.7.0, yet its `/api/v1/meta` still
  // carries every field the binding reads, so such a host would pass the checks
  // above and fail on everything after them. The record here is the captured
  // one with only `host_version` moved, and the versions are ones the npm
  // registry lists, the canary included. No client is built for any of them:
  // nothing, not even the token, is sent.
  for (const hostVersion of [
    '2.0.0',
    '2.6.3',
    '2.6.0-canary.20261111095258-5518d54',
    'not-a-version',
  ]) {
    let clients = 0;
    const refused = await resolveVerifiedInstance(
      { live: [{ ...instance, hostVersion }], stale: 0, invalid: 0, truncated: false },
      () => {
        clients += 1;
        return gateClient()();
      },
    );
    check(`a ${hostVersion} registry record refuses before any client exists — nothing is sent`,
      !refused.ok && refused.reason === 'unsupported-version' && clients === 0,
      refused.ok ? 'resolved' : `${refused.reason} clients=${clients}`);
  }

  // The second line: the wire the server ANNOUNCES must be the one its
  // recorded version speaks. A 0.x record answering with the KAP field (the
  // one field 2.7.x adds to meta, captured live from 2.7.2) refuses ahead of
  // the binding, and so does a 2.7.x record answering without it, or with a
  // KAP major this adapter does not speak.
  const agentProtocol = await resolveVerifiedInstance(one,
    gateClient((data) => ({ ...data, kimi_agent_protocol_version: '1.0.0' })));
  check('a 0.x record whose metadata announces the Kimi Agent Protocol refuses, ahead of the binding',
    !agentProtocol.ok && agentProtocol.reason === 'unsupported-protocol',
    agentProtocol.ok ? 'resolved' : agentProtocol.reason);
  for (const [label, hostVersion, patch] of [
    ['a 2.7.2 record answering with 0.x metadata', '2.7.2', (data: Record<string, unknown>) => ({ ...data, server_version: '2.7.2' })],
    ['a 2.7.2 record announcing KAP 2', '2.7.2', (data: Record<string, unknown>) => ({ ...data, server_version: '2.7.2', kimi_agent_protocol_version: '2.0.0' })],
    ['a 2.7.2 record announcing an unreadable protocol', '2.7.2', (data: Record<string, unknown>) => ({ ...data, server_version: '2.7.2', kimi_agent_protocol_version: '' })],
  ] as const) {
    const mismatched = await resolveVerifiedInstance(
      { live: [{ ...instance, hostVersion }], stale: 0, invalid: 0, truncated: false },
      gateClient(patch),
    );
    check(`${label} refuses as an unsupported protocol`,
      !mismatched.ok && mismatched.reason === 'unsupported-protocol',
      mismatched.ok ? 'resolved' : mismatched.reason);
  }
  // The KAP range itself: a 2.7.x record whose metadata announces KAP 1.x
  // resolves on the KAP wire (the captured 2.7.2 pair is exercised in the
  // KAP section below; this is the gate's arithmetic on the canary too).
  for (const hostVersion of ['2.7.2', '2.7.0-canary.20261120021741-0947717']) {
    const kapResolved = await resolveVerifiedInstance(
      { live: [{ ...instance, hostVersion }], stale: 0, invalid: 0, truncated: false },
      gateClient((data) => ({ ...data, server_version: hostVersion, kimi_agent_protocol_version: '1.0.0' })),
    );
    check(`a ${hostVersion} record announcing KAP 1.0.0 resolves on the KAP wire`,
      kapResolved.ok && kapResolved.wire === 'kap',
      kapResolved.ok ? kapResolved.wire : kapResolved.reason);
  }
}

// ── 4. The response-body ceiling ────────────────────────────────────────────
//
// The ceiling must hold AT the read: an oversized body is refused while it is
// still arriving, never materialized whole and measured afterwards. Stated
// precisely, because the difference matters — RETENTION is bounded by the
// ceiling, and consumption stops within one transport chunk past it (plus the
// stream's read-ahead). That is a bounded-retention guarantee, not an exact
// cap on transported bytes.
//
// It is counted in BYTES — a UTF-16 length undercounts every multi-byte
// character, which is how a body several times the ceiling slips past a
// code-unit check. And an answer this client will not act on is TORN DOWN,
// not merely left unread.

{
  /** A stream that hands out one chunk per pull, recording pulls and cancellation. */
  function chunkedStream(chunks: Uint8Array[]): {
    stream: ReadableStream<Uint8Array>;
    pulled: () => number;
    cancelled: () => boolean;
  } {
    let index = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(chunks[index]!);
        index += 1;
      },
      cancel() {
        cancelled = true;
      },
    });
    return { stream, pulled: () => index, cancelled: () => cancelled };
  }

  const streamingClient = (stream: ReadableStream<Uint8Array>, maxBytes: number) => new KimiReadOnlyHttp({
    baseUrl: 'http://127.0.0.1:1',
    maxBytes,
    fetchImpl: async () => ({
      status: 200,
      body: stream,
      text: async () => {
        throw new Error('a response with a body stream must never fall back to text()');
      },
    }),
  });

  const oversized = chunkedStream(Array.from({ length: 12 }, () => new Uint8Array(32)));
  const tooLarge = await streamingClient(oversized.stream, 64).getJson('/api/v1/meta');
  check('an oversized streamed body is cancelled a bounded distance past the ceiling',
    !tooLarge.ok && tooLarge.reason === 'too-large'
      && oversized.cancelled() && oversized.pulled() < 12 && oversized.pulled() <= 5,
    `pulled=${oversized.pulled()}/12 cancelled=${oversized.cancelled()} `
    + '— ceiling 64B, chunk 32B: overflow is seen on the chunk that crosses it, not at the exact byte');

  // Multi-chunk UTF-8 with a character SPLIT across the chunk boundary: a
  // per-chunk decode without `{stream: true}` would corrupt it into
  // replacement characters and the envelope would come back wrong.
  const payload = JSON.stringify({
    code: 0, msg: 'success', data: { text: 'héllo 漢字 ✓' }, request_id: 'r-stream',
  });
  const encoded = new TextEncoder().encode(payload);
  const multiByteAt = encoded.findIndex((byte) => byte >= 0x80);
  const splitAt = multiByteAt + 1; // one byte into a multi-byte sequence
  const under = chunkedStream([encoded.subarray(0, splitAt), encoded.subarray(splitAt)]);
  const parsed = await streamingClient(under.stream, 64 * 1024).getJson<{ text?: unknown }>('/api/v1/meta');
  check('a streamed body under the ceiling decodes across chunk boundaries',
    multiByteAt > 0 && parsed.ok && parsed.data.text === 'héllo 漢字 ✓'
      && parsed.requestId === 'r-stream',
    `split=${splitAt} of ${encoded.byteLength} bytes`);

  // The bytes-not-code-units pin, on the defensive re-cap path an injected
  // text()-only fake takes.
  const ceiling = 200;
  const wideBody = JSON.stringify({
    code: 0, msg: 'success', data: { text: '漢'.repeat(60) }, request_id: 'r-wide',
  });
  const wide = await new KimiReadOnlyHttp({
    baseUrl: 'http://127.0.0.1:1',
    maxBytes: ceiling,
    fetchImpl: async () => ({ status: 200, text: async () => wideBody }),
  }).getJson('/api/v1/meta');
  check('the body ceiling counts bytes, not UTF-16 code units',
    wideBody.length <= ceiling && Buffer.byteLength(wideBody, 'utf8') > ceiling
      && !wide.ok && wide.reason === 'too-large',
    `codeUnits=${wideBody.length} bytes=${Buffer.byteLength(wideBody, 'utf8')} ceiling=${ceiling}`);

  // An unauthorized answer carries nothing this client acts on, so its body
  // must not be read at all. Both accessors trap.
  let bodyTouched = false;
  const trap = await new KimiReadOnlyHttp({
    baseUrl: 'http://127.0.0.1:1',
    maxBytes: 64,
    fetchImpl: async () => ({
      status: 401,
      get body(): ReadableStream<Uint8Array> | null {
        bodyTouched = true;
        return null;
      },
      text: async () => {
        bodyTouched = true;
        throw new Error('the body of an unauthorized answer must not be read');
      },
    }),
  }).getJson('/api/v1/meta');
  check('an unauthorized answer is refused without reading its body',
    !trap.ok && trap.reason === 'unauthorized' && trap.status === 401 && !bodyTouched,
    `touched=${bodyTouched}`);

  // Not reading the body is only half of it. The body of an answer we refuse
  // is never consumed, so the TRANSPORT has to come down: left alone, the
  // stream keeps arriving for as long as an endpoint that just failed to
  // authenticate us cares to feed it. The stream carries a zero high-water
  // mark, so a pull can only mean somebody read from it.
  let unauthorizedPulls = 0;
  let unauthorizedTextCalled = false;
  let capturedSignal: AbortSignal | undefined;
  const liveBody = new ReadableStream<Uint8Array>({
    pull(controller) {
      unauthorizedPulls += 1;
      controller.enqueue(new Uint8Array(32));
    },
  }, { highWaterMark: 0 });
  const torndown = await new KimiReadOnlyHttp({
    baseUrl: 'http://127.0.0.1:1',
    maxBytes: 64,
    fetchImpl: async (_url, init) => {
      capturedSignal = init.signal;
      return {
        status: 401,
        body: liveBody,
        text: async () => {
          unauthorizedTextCalled = true;
          throw new Error('the body of an unauthorized answer must not be read');
        },
      };
    },
  }).getJson('/api/v1/meta');
  check('an unauthorized answer aborts its transport rather than leaving the stream live',
    !torndown.ok && torndown.reason === 'unauthorized'
      && unauthorizedPulls === 0 && !unauthorizedTextCalled
      && capturedSignal?.aborted === true,
    `pulls=${unauthorizedPulls} text=${unauthorizedTextCalled} aborted=${capturedSignal?.aborted}`);
}

// ── 5. The runtime token read: bounded, and read ONCE per operation ─────────
//
// Diagnosis already reads `server.token` through a 4KB ceiling; the runtime
// read must agree. Something larger than that ceiling is not a token, so it
// must yield NO credential rather than an unbounded read followed by a bearer
// header carrying whatever the file held.
//
// And one operation takes ONE snapshot of it. An attach that read the token
// twice — once for the verified HTTP client, once for the socket — would, on a
// rotation landing between the two reads, produce a single connection whose
// two transports authenticate as different identities.

{
  // Mirrored from implementation.ts's SERVER_TOKEN_MAX_BYTES, which stays
  // package-internal: the facade exports the adapter and the gate, nothing else.
  const tokenCeiling = 4 * 1024;
  const tokenHome = mkdtempSync(join(tmpdir(), 'kimi-token-'));
  try {
    const authorizations: Array<string | undefined> = [];
    const tokenAdapter = () => new KimiAdapter({
      env: { KIMI_CODE_HOME: tokenHome },
      homeDir: '/fixture/home',
      instanceScan: () => ({
        live: [boundInstance('token-server', 'http://127.0.0.1:1', 1)],
        stale: 0, invalid: 0, truncated: false,
      }),
      fetchImpl: async (_url, init) => {
        authorizations.push(init.headers.authorization);
        return {
          status: 200,
          text: async () => JSON.stringify({
            code: 0, msg: 'success', data: boundMeta({ ok: true }), request_id: 'r',
          }),
        };
      },
    });

    writeFileSync(kimiServerTokenPath(tokenHome), 'x'.repeat(tokenCeiling + 1));
    await tokenAdapter().isAvailable();
    check('an oversized server.token yields no credential at all',
      authorizations.length > 0 && authorizations.every((value) => value === undefined),
      `requests=${authorizations.length}`);

    authorizations.length = 0;
    writeFileSync(kimiServerTokenPath(tokenHome), 'a-real-token\n');
    await tokenAdapter().isAvailable();
    check('a token within the ceiling is still carried as a bearer credential',
      authorizations.length > 0 && authorizations.every((value) => value === 'Bearer a-real-token'),
      `requests=${authorizations.length}`);
  } finally {
    rmSync(tokenHome, { recursive: true, force: true });
  }

  // An injected reader owes the same ceiling the file read applies. One that
  // ignores it must still yield no credential, never a bearer header carrying
  // whatever it returned.
  const injectedAuthorizations: Array<string | undefined> = [];
  await new KimiAdapter({
    env: {}, homeDir: '/fixture/home',
    instanceScan: () => ({
      live: [boundInstance('injected-server', 'http://127.0.0.1:1', 1)],
      stale: 0, invalid: 0, truncated: false,
    }),
    readToken: () => 'x'.repeat(tokenCeiling + 1),
    fetchImpl: async (_url, init) => {
      injectedAuthorizations.push(init.headers.authorization);
      return {
        status: 200,
        text: async () => JSON.stringify({
          code: 0, msg: 'success', data: boundMeta({ ok: true }), request_id: 'r',
        }),
      };
    },
  }).isAvailable();
  check('an oversized INJECTED token yields no credential either',
    injectedAuthorizations.length > 0
      && injectedAuthorizations.every((value) => value === undefined),
    `requests=${injectedAuthorizations.length}`);

  // The snapshot: a reader that hands out a NEW token on every call. If attach
  // read it twice, the socket would carry `token-2` while the HTTP client
  // carried `token-1`.
  let tokenReads = 0;
  const attachAuthorizations: Array<string | undefined> = [];
  const socketTokens: Array<string | undefined> = [];
  const rotating = new KimiAdapter({
    env: {}, homeDir: '/fixture/home',
    instanceScan: () => ({
      live: [boundInstance('rotating-server', 'http://127.0.0.1:1', 1)],
      stale: 0, invalid: 0, truncated: false,
    }),
    readToken: () => `token-${(tokenReads += 1)}`,
    fetchImpl: async (_url, init) => {
      attachAuthorizations.push(init.headers.authorization);
      return {
        status: 200,
        text: async () => JSON.stringify({
          code: 0, msg: 'success',
          // `id` answers the attach's own `GET /api/v1/sessions/s-rotating`: the roster lists nothing,
          // and an unlisted id attaches only when the host confirms it holds that session.
          data: boundMeta({ id: 's-rotating', items: [], has_more: false }),
          request_id: 'r',
        }),
      };
    },
    observe: {
      socketFactory: (_url, token) => {
        socketTokens.push(token);
        return { send: () => {}, close: () => {}, addEventListener: () => {} };
      },
      setInterval: () => 0,
      clearInterval: () => {},
    },
  });
  const rotatingConnection = await rotating.attach('s-rotating');
  rotatingConnection.subscribe(() => {}); // opening the socket is what spends the token
  await rotatingConnection.close();
  const carried = [...new Set(attachAuthorizations.map((value) => value?.replace(/^Bearer /, '')))];
  check('one attach takes one token snapshot and both transports carry it',
    carried.length === 1 && socketTokens.length === 1 && socketTokens[0] === carried[0],
    `http=${carried.join(',')} socket=${socketTokens.join(',')} reads=${tokenReads}`);

  // ONE snapshot per attach, and a NEW one per generation. The attach verifies
  // an identity for a moment; the connection outlives it, so a server that
  // restarts on another port with another token would otherwise receive the old
  // proof for as long as the connection lives. The reverifier attach installs
  // must therefore re-run the WHOLE gate — a fresh registry scan, the identity
  // check against it, and one new token snapshot for both transports.
  {
    class WiringSocket implements KimiSocketLike {
      private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
      send(): void {}
      close(): void {}
      addEventListener(type: string, listener: (event: unknown) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
      }
      fire(type: string): void {
        for (const listener of this.listeners.get(type) ?? []) listener({});
      }
    }

    let generation = 1;
    let scans = 0;
    const sockets: WiringSocket[] = [];
    const socketOpens: Array<{ url: string; token: string | undefined }> = [];
    const httpCalls: Array<{ origin: string; authorization: string | undefined }> = [];
    let wiringTick: (() => void) | undefined;
    const wiring = new KimiAdapter({
      env: {}, homeDir: '/fixture/home',
      // The server this adapter can find, and the credential it can read, both
      // change when the generation does — as they do across a Kimi restart.
      instanceScan: () => {
        scans += 1;
        return {
          live: [boundInstance(
            `wiring-server-${generation}`,
            `http://127.0.0.1:${8_000 + generation}`,
            8_000 + generation,
          )],
          stale: 0, invalid: 0, truncated: false,
        };
      },
      readToken: () => `wiring-token-${generation}`,
      fetchImpl: async (url, init) => {
        httpCalls.push({ origin: new URL(url).origin, authorization: init.headers.authorization });
        return {
          status: 200,
          text: async () => JSON.stringify({
            code: 0, msg: 'success',
            // A restart is a NEW API generation, so its meta id moves too. `id` confirms the unlisted
            // session the attach asks the host for.
            data: boundMeta({ server_id: `api-generation-${generation}`, id: 's-wiring', items: [], has_more: false }),
            request_id: 'r',
          }),
        };
      },
      observe: {
        socketFactory: (url, token) => {
          socketOpens.push({ url, token });
          const socket = new WiringSocket();
          sockets.push(socket);
          return socket;
        },
        setInterval: (handler) => { wiringTick = handler; return 1; },
        clearInterval: () => { wiringTick = undefined; },
      },
    });

    const wiringConnection = await wiring.attach('s-wiring');
    wiringConnection.subscribe(() => {}); // opens the first generation's socket
    const scansAtAttach = scans;
    generation = 2; // the Kimi server restarts: new port, new server id, new token
    sockets[0]!.fire('close');
    await Bun.sleep(30);
    wiringTick?.();
    await Bun.sleep(60);
    check('attach installs a reverifier that re-runs the whole gate on a fresh token snapshot',
      scans > scansAtAttach
        && socketOpens.length === 2
        && socketOpens[1]?.url === 'ws://127.0.0.1:8002/api/v1/ws'
        && socketOpens[1]?.token === 'wiring-token-2'
        && httpCalls.some((call) => call.origin === 'http://127.0.0.1:8002'
          && call.authorization === 'Bearer wiring-token-2'),
      `scans=${scans} (${scansAtAttach} at attach) sockets=${JSON.stringify(socketOpens)}`);
    check('nothing after the restart still speaks to the generation that ended',
      !httpCalls.slice(httpCalls.findIndex((call) => call.origin === 'http://127.0.0.1:8002'))
        .some((call) => call.origin === 'http://127.0.0.1:8001'),
      httpCalls.map((call) => call.origin).join(','));
    await wiringConnection.close();
  }
}

// ── 6. Active/agent time: the capped-inter-event-gap arithmetic ─────────────
//
// The journal records WHEN work happened and never how long it took, so both
// figures are estimates and the ESTIMATOR is what has to be pinned. Two
// properties carry the whole account: a gap counts only up to the cap, and
// overlap between concurrent streams counts ONCE as wall clock while counting
// per stream as agent work.

{
  const cap = KIMI_ACTIVE_GAP_CAP_MS;
  check('the gap cap is five minutes and the method is named',
    cap === 5 * 60 * 1000 && KIMI_ACTIVE_TIME_METHOD === 'capped-inter-event-gap',
    `${cap}ms ${KIMI_ACTIVE_TIME_METHOD}`);

  // Nothing precedes a stream's first event, so a lone event measures ZERO —
  // never "active for as long as the cap allows".
  const single = activeTimeAccount(new Map([['main', [1_000]]]), cap);
  check('a single-event stream measures zero',
    activeIntervals([1_000], cap).length === 0 && single.activeMs === 0 && single.agentMs === 0,
    JSON.stringify(single));

  // 0s / 60s / 600s with a 300s cap: the 60s gap counts whole, the 540s gap
  // truncates to the cap, and the two intervals do not touch.
  const capped = activeTimeAccount(new Map([['main', [0, 60_000, 600_000]]]), 300_000);
  check('a gap past the cap counts only the cap',
    capped.activeMs === 360_000 && capped.agentMs === 360_000,
    JSON.stringify(capped));

  // A repeated or out-of-order timestamp is not work.
  const repeated = activeTimeAccount(new Map([['main', [5_000, 5_000, 4_000]]]), cap);
  check('a non-positive gap contributes nothing',
    repeated.activeMs === 1_000 && repeated.agentMs === 1_000, JSON.stringify(repeated));

  // THE CASE THE TWO FIGURES EXIST FOR: a subagent works one minute inside the
  // main stream's two. Wall clock is still two minutes; agent work is three.
  const parallel = activeTimeAccount(new Map([
    ['main', [0, 60_000, 120_000]],
    ['agent-1', [30_000, 90_000]],
  ]), cap);
  check('a parallel subagent minute adds agentMs and no activeMs',
    parallel.activeMs === 120_000 && parallel.agentMs === 180_000, JSON.stringify(parallel));

  // Disjoint streams have nothing to merge, so the two figures agree.
  const disjoint = activeTimeAccount(new Map([
    ['main', [0, 60_000]],
    ['agent-1', [600_000, 660_000]],
  ]), cap);
  check('disjoint streams add up without double counting',
    disjoint.activeMs === 120_000 && disjoint.agentMs === 120_000, JSON.stringify(disjoint));

  check('merging counts overlapping wall clock once',
    mergedIntervalMs([[0, 100], [50, 150], [400, 500]]) === 250,
    String(mergedIntervalMs([[0, 100], [50, 150], [400, 500]])));
}

// ── 7. The wire-journal reader ──────────────────────────────────────────────
//
// A read-only sidecar over files another product appends to at will, so it owes
// the same discipline as every other reader here: bounded at the ITERATION and
// at the READ, truncation REPORTED rather than silently applied, and the file
// type proven on the opened descriptor. The cases below are the ones where a
// reader that merely "reads the file" goes wrong — a huge journal, a hot
// journal, a half-written line, a rotated file, and a path that is not a file
// at all.

{
  const usageRow = (
    time: number,
    counts: Partial<{ inputOther: number; output: number; inputCacheRead: number; inputCacheCreation: number }> = {},
    extra: Record<string, unknown> = {},
  ) => `${JSON.stringify({
    type: 'usage.record',
    model: 'kimi-code/k3',
    usage: {
      inputOther: counts.inputOther ?? 10,
      output: counts.output ?? 1,
      inputCacheRead: counts.inputCacheRead ?? 0,
      inputCacheCreation: counts.inputCacheCreation ?? 0,
    },
    usageScope: 'turn',
    time,
    ...extra,
  })}\n`;

  const wireHome = mkdtempSync(join(tmpdir(), 'kimi-wire-'));
  const wireRoot = join(wireHome, 'sessions');
  const sessionId = 'session_fixture';
  const agentsDirectory = join(wireRoot, 'wd_fixture_a1b2', sessionId, 'agents');
  const wirePath = (stream: string) => join(agentsDirectory, stream, 'wire.jsonl');
  const writeStream = (stream: string, body: string) => {
    mkdirSync(join(agentsDirectory, stream), { recursive: true });
    writeFileSync(wirePath(stream), body);
    return { streamId: stream, wirePath: wirePath(stream) };
  };
  const stubIo = (overrides: Partial<KimiWireIo>): KimiWireIo => ({ ...defaultKimiWireIo, ...overrides });

  try {
    // A decoy workspace that holds a DIFFERENT session: discovery must probe it
    // and move on rather than reading somebody else's journal.
    mkdirSync(join(wireRoot, 'wd_decoy_0000', 'session_someone_else', 'agents', 'main'), { recursive: true });

    const main = writeStream('main', [
      '{"type":"turn.prompt","time":1}',
      usageRow(1_000, { inputOther: 100, output: 10, inputCacheRead: 5, inputCacheCreation: 1 }).trim(),
      'not json at all {{{',
      '{"type":"llm.request","time":2}',
      usageRow(2_000, { inputOther: 200, output: 20 }, { usageScope: 'session' }).trim(),
      '',
    ].join('\n'));
    const subagent = writeStream('agent-1', usageRow(1_500));

    const found = locateKimiWireStreams(wireRoot, sessionId);
    check('discovery finds every agent stream of one session',
      found.streams.map((stream) => stream.streamId).join(',') === 'agent-1,main'
        && found.streams[1]?.wirePath === main.wirePath
        && found.truncated === false,
      found.streams.map((stream) => stream.streamId).join(','));
    check('a session with no journal yields no streams at all',
      locateKimiWireStreams(wireRoot, 'session_absent').streams.length === 0);

    const mainTail = new KimiWireTail([main]);
    const firstRead = mainTail.read();
    check('only usage rows are decoded; every other line is skipped without error',
      firstRead.records.length === 2 && firstRead.failedStreams === 0
        && firstRead.records[0]?.inputOther === 100 && firstRead.records[0]?.output === 10
        && firstRead.records[0]?.inputCacheRead === 5 && firstRead.records[0]?.inputCacheCreation === 1,
      JSON.stringify(firstRead.records));
    check('a session-scoped usage row is kept — compaction is real usage',
      firstRead.records[1]?.timeMs === 2_000 && firstRead.records[1]?.inputOther === 200,
      JSON.stringify(firstRead.records[1]));
    check('a journal inside the tail cap is not reported clipped',
      firstRead.clipped === false && firstRead.oversizedLines === 0);

    appendFileSync(main.wirePath, usageRow(1_000, { inputOther: 100, output: 10, inputCacheRead: 5, inputCacheCreation: 1 }));
    check('an identical usage row appended again is counted once',
      mainTail.read().records.length === 0);
    appendFileSync(main.wirePath, usageRow(3_000));
    check('a genuinely new usage row is read on the next tick',
      mainTail.read().records.map((record) => record.timeMs).join(',') === '3000');

    // A journal is appended to WHILE it is read, so the last line is routinely
    // half-written. Half a line is not a row: it is held until its newline.
    const partial = writeStream('partial', `${usageRow(10_000).trim()}\n${usageRow(11_000).trim().slice(0, 40)}`);
    const partialTail = new KimiWireTail([partial]);
    const held = partialTail.read();
    appendFileSync(partial.wirePath, `${usageRow(11_000).trim().slice(40)}\n`);
    const completed = partialTail.read();
    check('a trailing partial line is held and parsed once it completes',
      held.records.length === 1 && held.records[0]?.timeMs === 10_000
        && completed.records.length === 1 && completed.records[0]?.timeMs === 11_000,
      `held=${held.records.length} completed=${completed.records.length}`);

    // One line must never become unbounded retention.
    const oversized = writeStream('oversized', [
      usageRow(20_000, {}, { pad: 'p'.repeat(KIMI_WIRE_MAX_LINE_BYTES + 1_024) }).trim(),
      usageRow(21_000).trim(),
      '',
    ].join('\n'));
    const oversizedRead = new KimiWireTail([oversized]).read();
    check('an oversized line is dropped, counted, and the next line still parses',
      oversizedRead.oversizedLines === 1 && oversizedRead.records.length === 1
        && oversizedRead.records[0]?.timeMs === 21_000,
      `oversized=${oversizedRead.oversizedLines} records=${oversizedRead.records.length}`);

    // A hot journal must not make ONE tick unbounded: the tick cap is consumed
    // now and the remainder on the next read, with nothing lost in between.
    const rowsPerTick = 400;
    const padded = Array.from({ length: rowsPerTick }, (_unused, index) =>
      usageRow(30_000 + index, {}, { pad: 'p'.repeat(900) })).join('');
    const hot = writeStream('hot', padded);
    const hotTail = new KimiWireTail([hot]);
    const tick1 = hotTail.read();
    const tick2 = hotTail.read();
    const tick3 = hotTail.read();
    const consumed = tick1.records.length + tick2.records.length + tick3.records.length;
    check('the per-tick byte cap defers the remainder to the next read',
      padded.length > KIMI_WIRE_TICK_CAP_BYTES
        && tick1.records.length > 0 && tick1.records.length < rowsPerTick
        && consumed === rowsPerTick
        && new Set([...tick1.records, ...tick2.records, ...tick3.records].map((r) => r.timeMs)).size === rowsPerTick,
      `bytes=${padded.length} ticks=${tick1.records.length}/${tick2.records.length}/${tick3.records.length}`);

    // A pass reports the BYTES it took, not only the rows it decoded. That is
    // the only signal a caller draining a window can trust: rows can be zero
    // while a whole tick cap of tool lines went past. The observe baseline
    // repeats read() until a pass takes nothing at all, so a no-change tick has
    // to report exactly zero.
    const meteredBody = usageRow(50_000) + usageRow(51_000);
    const metered = writeStream('metered', meteredBody);
    const meteredTail = new KimiWireTail([metered]);
    const meteredFirst = meteredTail.read();
    const meteredIdle = meteredTail.read();
    check('a read reports the bytes it consumed, and reports zero when nothing changed',
      meteredFirst.bytesConsumed === Buffer.byteLength(meteredBody)
        && meteredFirst.records.length === 2 && meteredIdle.bytesConsumed === 0,
      `first=${meteredFirst.bytesConsumed} body=${Buffer.byteLength(meteredBody)} idle=${meteredIdle.bytesConsumed}`);

    // A journal older than the tail cap is read from the tail, and the window
    // it could not see is reported for the rest of the connection.
    const filler = `${'f'.repeat(1_023)}\n`;
    const huge = writeStream('huge', filler.repeat(Math.ceil(KIMI_WIRE_TAIL_CAP_BYTES / 1_024) + 200));
    const hugeRead = new KimiWireTail([huge]).read();
    check('a journal past the tail cap is read from its tail and reports the window clipped',
      hugeRead.clipped === true, `clipped=${hugeRead.clipped}`);

    // The WORST placement of that cut: exactly at the start of a complete usage
    // row. Nothing in the bytes says so — the row parses perfectly — so a reader
    // that leans on the parser to reject a mid-line suffix counts a row it may
    // only be seeing half of on some other cut. The contract is the cheaper one:
    // a mid-file start always discards up to the next newline, which here costs
    // one whole row inside a window the same arithmetic already clipped.
    //
    // The fixture makes the cut land there by construction: the region from that
    // row to EOF is EXACTLY one tail cap, so `size - cap` is its first byte.
    const cutRow = usageRow(60_000);
    const afterCut = usageRow(61_000) + usageRow(62_000);
    const cutFillerLine = `${'#'.repeat(1_023)}\n`;
    const cutPadBytes = KIMI_WIRE_TAIL_CAP_BYTES - Buffer.byteLength(cutRow + afterCut);
    const cutWholeLines = Math.floor(cutPadBytes / cutFillerLine.length);
    const cutRestBytes = cutPadBytes - cutWholeLines * cutFillerLine.length;
    const cutTailRegion = cutRow + afterCut + cutFillerLine.repeat(cutWholeLines)
      + (cutRestBytes > 0 ? `${'#'.repeat(cutRestBytes - 1)}\n` : '');
    // Anything at all ahead of the cut; it exists only to push the cut off byte
    // zero, and is never read.
    const cutStream = writeStream('cut', cutFillerLine.repeat(4) + cutTailRegion);
    const cutRead = new KimiWireTail([cutStream]).read();
    check('a tail cut landing exactly at a line start drops that row and keeps the next ones',
      Buffer.byteLength(cutTailRegion) === KIMI_WIRE_TAIL_CAP_BYTES
        && cutRead.records.map((record) => record.timeMs).join(',') === '61000,62000'
        && cutRead.clipped === true,
      `tail=${Buffer.byteLength(cutTailRegion)} cap=${KIMI_WIRE_TAIL_CAP_BYTES}`
      + ` records=${cutRead.records.map((record) => record.timeMs).join(',')} clipped=${cutRead.clipped}`);

    // Rotation/truncation: the held offset now addresses bytes that are gone,
    // and the dedupe memory describes a file that no longer exists.
    const rotating = writeStream('rotating', usageRow(40_000) + usageRow(41_000) + usageRow(42_000));
    const rotatingTail = new KimiWireTail([rotating]);
    const beforeShrink = rotatingTail.read();
    writeFileSync(rotating.wirePath, usageRow(40_000));
    const afterShrink = rotatingTail.read();
    check('a shrunken journal re-tails, clears its dedupe memory, and reports itself clipped',
      beforeShrink.records.length === 3 && beforeShrink.clipped === false
        && afterShrink.records.length === 1 && afterShrink.records[0]?.timeMs === 40_000
        && afterShrink.clipped === true,
      `before=${beforeShrink.records.length} after=${afterShrink.records.length} clipped=${afterShrink.clipped}`);

    // A byte ceiling says nothing about how long an OPEN takes. open(2) on a
    // FIFO for read waits for a writer, so a FIFO dropped where a journal
    // belongs would hang a poll tick with every other bound intact.
    mkdirSync(join(agentsDirectory, 'fifo'), { recursive: true });
    const fifoStream = { streamId: 'fifo', wirePath: wirePath('fifo') };
    let fifoMade = false;
    try {
      fifoMade = Bun.spawnSync(['mkfifo', fifoStream.wirePath]).success;
    } catch {
      fifoMade = false;
    }
    if (fifoMade) {
      const fifoTail = new KimiWireTail([fifoStream]);
      const startedAt = Date.now();
      let fifoThrew = false;
      try {
        fifoTail.readStream(fifoStream);
      } catch {
        fifoThrew = true;
      }
      const elapsed = Date.now() - startedAt;
      check('a FIFO in place of a wire journal is refused instead of waited on',
        fifoThrew && elapsed < 2_000 && fifoTail.read().failedStreams === 1,
        `threw=${fifoThrew} ms=${elapsed}`);
    } else {
      check('a FIFO in place of a wire journal is refused instead of waited on', true,
        'mkfifo unavailable');
    }

    // A symlink points wherever whoever dropped it chose; the open refuses the
    // path itself rather than resolving it.
    mkdirSync(join(agentsDirectory, 'linked'), { recursive: true });
    const linkedStream = { streamId: 'linked', wirePath: wirePath('linked') };
    symlinkSync(main.wirePath, linkedStream.wirePath);
    let symlinkThrew = false;
    try {
      new KimiWireTail([linkedStream]).readStream(linkedStream);
    } catch {
      symlinkThrew = true;
    }
    check('a symlinked wire journal is refused rather than followed', symlinkThrew);

    check('an unreadable stream is counted, not allowed to fail the whole pass',
      new KimiWireTail([{ streamId: 'gone', wirePath: join(agentsDirectory, 'gone', 'wire.jsonl') }, main])
        .read().failedStreams === 1);

    // Truncation must TRAVEL: telemetry built on a partial listing reports
    // itself clipped rather than presenting a partial account as a whole one.
    const workspaceClipped = locateKimiWireStreams(wireRoot, sessionId, stubIo({
      listNames: (directory, maxEntries) => ({
        ...defaultKimiWireIo.listNames(directory, maxEntries),
        truncated: directory === wireRoot,
      }),
    }));
    check('a truncated workspace listing is reported alongside what it did find',
      workspaceClipped.truncated === true && workspaceClipped.streams.length > 0,
      `streams=${workspaceClipped.streams.length}`);

    const agentsClipped = locateKimiWireStreams(wireRoot, sessionId, stubIo({
      listNames: (directory, maxEntries) => ({
        ...defaultKimiWireIo.listNames(directory, maxEntries),
        truncated: directory === agentsDirectory,
      }),
    }));
    check('a truncated agents listing is reported — an unread stream is missing work',
      agentsClipped.truncated === true && agentsClipped.streams.length > 0,
      `streams=${agentsClipped.streams.length}`);

    // The defensive re-cap, the same one scanKimiInstances applies: an io that
    // ignores its own ceiling must still cost bounded work, and its excess must
    // surface as truncation rather than as a silently chosen subset.
    let probes = 0;
    const flooded = locateKimiWireStreams(wireRoot, sessionId, stubIo({
      listNames: (directory, maxEntries) => (directory === wireRoot
        ? {
          names: Array.from({ length: KIMI_WIRE_WORKSPACE_SCAN_MAX + 40 }, (_unused, index) =>
            `wd_flood_${String(index).padStart(4, '0')}`),
          truncated: false,
        }
        : defaultKimiWireIo.listNames(directory, maxEntries)),
      isDirectory: (path) => {
        probes += 1;
        return defaultKimiWireIo.isDirectory(path);
      },
    }));
    check('an io that ignores the workspace ceiling is re-capped and reports truncation',
      flooded.truncated === true && probes === KIMI_WIRE_WORKSPACE_SCAN_MAX,
      `probes=${probes} truncated=${flooded.truncated}`);

    // ── The session id is a PATH COMPONENT, and it comes from outside ───────
    //
    // `join(wireRoot, workspace, sessionId, 'agents')` turns a caller- or
    // server-supplied string into a filesystem path this reader then opens. One
    // separator is all it takes to leave the Kimi home entirely. A rejected id
    // yields NO streams — the honest "no telemetry" answer this module already
    // has for a session with no journal — and never a throw, because this runs
    // inside a poll tick.
    //
    // NEGATIVE CONTROL on the injected io: a rejected id must cost ZERO io
    // calls, which is a stronger statement than "no call outside the root".
    const hostileIds: Array<[string, string]> = [
      ['a parent-directory traversal', '../../etc'],
      ['a bare parent directory', '..'],
      ['a bare current directory', '.'],
      ['an absolute path', '/etc/passwd'],
      ['a forward separator', 'session/../../etc'],
      ['a backslash separator', 'session\\..\\..\\etc'],
      ['a NUL byte', 'session\0/etc'],
      ['an empty id', ''],
    ];
    const admitted: string[] = [];
    for (const [name, hostileId] of hostileIds) {
      let ioCalls = 0;
      const counting = stubIo({
        listNames: (directory, maxEntries) => {
          ioCalls += 1;
          return defaultKimiWireIo.listNames(directory, maxEntries);
        },
        isDirectory: (path) => {
          ioCalls += 1;
          return defaultKimiWireIo.isDirectory(path);
        },
        openRead: (path) => {
          ioCalls += 1;
          return defaultKimiWireIo.openRead(path);
        },
      });
      let threw = '';
      let streams = -1;
      try {
        streams = locateKimiWireStreams(wireRoot, hostileId, counting).streams.length;
      } catch (error) {
        threw = String(error);
      }
      if (streams !== 0 || ioCalls !== 0 || threw !== '') {
        admitted.push(`${name}: streams=${streams} io=${ioCalls} ${threw}`);
      }
    }
    check('an unsafe session id yields zero streams, issues ZERO io calls, and never throws',
      admitted.length === 0, admitted.join(' | '));

    // The workspace name comes from a directory another product writes, so it
    // gets the same rule — and the resolved-path containment behind it is what
    // holds if the component rule ever misses a form.
    let escapeProbed = '';
    const escapingListing = locateKimiWireStreams(wireRoot, sessionId, stubIo({
      listNames: (directory, maxEntries) => (directory === wireRoot
        ? { names: ['..', '../..', 'wd_fixture_a1b2'], truncated: false }
        : defaultKimiWireIo.listNames(directory, maxEntries)),
      isDirectory: (path) => {
        if (!path.startsWith(wireRoot)) escapeProbed = path;
        return defaultKimiWireIo.isDirectory(path);
      },
    }));
    // ...and a legitimate id still resolves, so the rule refuses hostility
    // rather than telemetry: the escaping listing must find exactly what an
    // unmolested one does.
    const honestListing = locateKimiWireStreams(wireRoot, sessionId);
    check('an escaping workspace name is skipped, and the real one is still found',
      escapeProbed === ''
        && honestListing.streams.length > 0
        && escapingListing.streams.map((stream) => stream.streamId).join(',')
          === honestListing.streams.map((stream) => stream.streamId).join(','),
      `probed=${escapeProbed} streams=${escapingListing.streams.map((s) => s.streamId).join(',')}`);
  } finally {
    rmSync(wireHome, { recursive: true, force: true });
  }
}

// ── 8. Fake server + the adapter paths that consume it ──────────────────────

interface ServerLog { method: string; path: string }
const requests: ServerLog[] = [];
const profilePosts: Array<{ id: string; title: unknown }> = [];
/** Multipart uploads the fake server received, parsed into plain fields for assertions. */
const uploadPosts: Array<{ name: string; mediaType: string; text: string }> = [];
let sessionPages = 0;
/** undefined = serve the captured meta verbatim; otherwise patch its `data` first. */
let metaPatch: ((data: Record<string, unknown>) => Record<string, unknown>) | undefined;

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    requests.push({ method: request.method, path: url.pathname });
    const authorized = request.headers.get('authorization') === 'Bearer fixture-token';
    if (request.method === 'POST') {
      // The two writes the fake serves: the native rename route, answering with
      // the success envelope around a session-shaped row like upstream's
      // `sessionProfile.ts` handler does, and the file store's multipart
      // upload, answering the `FileMeta` the door turns into a content part.
      const profile = url.pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/profile$/);
      if (!authorized) return Response.json(FIXTURE.rest.metaUnauthorized, { status: 401 });
      if (url.pathname === '/api/v1/files') {
        const form = await request.formData();
        const part = form.get('file');
        if (!(part instanceof File)) {
          return Response.json({ code: 40001, msg: 'missing `file` field', data: null, request_id: 'fixture' });
        }
        const text = await part.text();
        uploadPosts.push({ name: part.name, mediaType: part.type, text });
        return Response.json({
          code: 0,
          msg: 'success',
          data: {
            id: 'file_fixture_1', name: part.name,
            media_type: part.type || 'application/octet-stream',
            size: text.length, created_at: '2026-08-14T09:00:00.000Z',
          },
          request_id: 'fixture',
        });
      }
      if (profile) {
        const body = await request.json() as { title?: unknown };
        profilePosts.push({ id: decodeURIComponent(profile[1]!), title: body?.title });
        return Response.json({
          code: 0,
          msg: 'success',
          data: { id: decodeURIComponent(profile[1]!), title: body?.title },
          request_id: 'fixture',
        });
      }
      return new Response('method not allowed', { status: 405 });
    }
    if (request.method !== 'GET') return new Response('method not allowed', { status: 405 });
    if (url.pathname === '/api/v1/healthz') return Response.json(FIXTURE.rest.healthz);
    if (!authorized) return Response.json(FIXTURE.rest.metaUnauthorized, { status: 401 });
    if (url.pathname === '/api/v1/meta') {
      if (!metaPatch) return Response.json(FIXTURE.rest.meta);
      return Response.json({
        code: 0,
        msg: 'success',
        data: metaPatch({ ...(FIXTURE.rest.meta!.data as Record<string, unknown>) }),
        request_id: 'fixture',
      });
    }
    if (url.pathname === '/api/v2/sessions') {
      sessionPages += 1;
      const body = structuredClone(FIXTURE.rest.v2Sessions) as {
        data: { items: unknown[]; has_more: boolean; next_page_token: string | null };
      };
      if (!url.searchParams.get('page_token')) {
        body.data.has_more = true;
        body.data.next_page_token = 'page-2';
      }
      return Response.json(body);
    }
    return Response.json(FIXTURE.rest.messagesUnknownSession);
  },
});

const listenPort = server.port ?? 0;
const baseUrl = `http://127.0.0.1:${listenPort}`;
// The adapter paths below run against the registry record AS CAPTURED —
// upstream's own `server_id`, `host_version`, and `started_at` — with only the
// address redirected at the fake server on its ephemeral port. Deriving any of
// those three from the served `/meta` instead is what let a gate that no real
// host could pass look healthy across this whole suite.
const FIXTURE_RECORD = decodeKimiInstanceRecord(FIXTURE.instanceRecord)!;
const fixtureInstance = {
  baseUrl,
  port: listenPort,
  pid: FIXTURE_RECORD.pid,
  serverId: FIXTURE_RECORD.serverId,
  hostVersion: FIXTURE_RECORD.hostVersion,
  startedAt: FIXTURE_RECORD.startedAt,
};
const scan: KimiInstanceScan = {
  live: [fixtureInstance],
  stale: 0,
  invalid: 0,
  truncated: false,
};

try {
  const adapter = new KimiAdapter({
    env: {},
    homeDir: '/fixture/home',
    instanceScan: () => scan,
    readToken: () => 'fixture-token',
  });

  // The posture is observe-FIRST and drive-for-owned. `observe` leads
  // `attachModes` because it is the mode every session supports; `live` is
  // reachable only for a session this process created (proved in the drive
  // suite). Resume stays false — the adapter never owns a Kimi process, so
  // there is nothing for it to resume into.
  check('adapter declares the http-websocket observe-plus-drive posture',
    adapter.capabilities.integrationKind === 'http-websocket'
      && adapter.capabilities.attachModes.join(',') === 'observe,live'
      && adapter.capabilities.supportsObserve === true
      && adapter.capabilities.supportsLiveAttach === true
      && adapter.capabilities.supportsResume === false
      && adapter.capabilities.supportsModelSwitch === true
      && adapter.capabilities.permissionGranularity === 'per-session',
    JSON.stringify(adapter.capabilities));
  // Native file input is ON: the prompt schema's image/file content parts are
  // backed by a real pipeline (inline base64 images, `/api/v1/files` uploads),
  // so the capability the broker and client both gate on tells the truth.
  check('adapter advertises native file input and still no artifact signal',
    adapter.capabilities.supportsNativeFileInput === true
      && adapter.capabilities.supportsNativeArtifact === false);
  // Cross-client Drive sharing is a claim about the CONNECTION, not the wire:
  // a joining socket is handed the existing drive connection, so the session
  // keeps exactly one writer. Without the flag the broker offers a second
  // client no join at all and it observes forever. The wire behaviour itself is
  // proved in `broker/test/broker/test-kimi-cross-client-join.ts`.
  check('adapter declares that two clients may share one drive connection',
    adapter.capabilities.supportsCrossClientDriveSharing === true);
  check('adapter advertises session creation and its readiness boundary',
    typeof (adapter as { createSession?: unknown }).createSession === 'function'
      && typeof (adapter as { canCreateSession?: unknown }).canCreateSession === 'function'
      && typeof (adapter as { prepareCreateSession?: unknown }).prepareCreateSession === 'function'
      && typeof (adapter as { listModels?: unknown }).listModels === 'function');

  // ── The DRIVE GATE's off surface ──────────────────────────────────────────
  //
  // Default-off, because nothing in the app can currently REQUEST `mode='live'`
  // — for any adapter — so advertising Drive would put affordances in front of
  // the user that end in a refused attach. With the gate off this adapter is
  // the K1 observe surface exactly.
  // THE WRITE SURFACE IS PRESENT, and presence is what the broker reads.
  //
  // These four used to appear only when `COSYNCING_KIMI_DRIVE` was set, and
  // their ABSENCE was the mechanism of the off state — deliberately absent
  // rather than throwing, because the broker decides what a tool can do by
  // asking whether the method EXISTS: `typeof b.createSession === 'function'`
  // builds the roster row (`runtime.ts:5136-5139`) and `!backend?.createSession`
  // answers the create route (`runtime.ts:4496`). The gate is gone, so the same
  // probe must now find all four.
  const writeSurface = ['createSession', 'canCreateSession', 'prepareCreateSession', 'listModels'] as const;
  check('the create surface is present, so the broker advertises a creatable tool',
    writeSurface.every((name) => typeof (adapter as unknown as Record<string, unknown>)[name] === 'function'),
    writeSurface.map((name) => `${name}=${typeof (adapter as unknown as Record<string, unknown>)[name]}`).join(','));
  check('the adapter advertises observe-first with live attach and model switching',
    adapter.capabilities.attachModes.join(',') === 'observe,live'
      && adapter.capabilities.supportsObserve === true
      && adapter.capabilities.supportsLiveAttach === true
      && adapter.capabilities.supportsModelSwitch === true
      && adapter.capabilities.supportsResume === false
      && adapter.capabilities.integrationKind === 'http-websocket',
    JSON.stringify(adapter.capabilities));
  // OWNERSHIP, not configuration, is what refuses a write now. This fixture
  // created nothing, so every session on it is foreign and a plain `live`
  // attach still refuses through the ownership conflict — the same refusal the
  // rollout gate used to produce as a side effect, arrived at by the rule that
  // was always doing the real work.
  const foreignLive = await adapter.attach(FIXTURE.sessionId, 'live')
    .then(() => undefined, (error: Error) => error);
  check('a live attach on a session this process does not own still refuses',
    isOwnershipConflictError(foreignLive), `${foreignLive?.name ?? '(did not throw)'}`);
  // Every OTHER write-class native action stays absent: each needs its own
  // transcript semantics, and an unimplemented one must not be advertised.
  // Rename is the exception — implemented natively through the profile route,
  // which is also what flips the broker's `canRenameNative`.
  check('adapter advertises native rename and no other unimplemented write action',
    typeof (adapter as unknown as Record<string, unknown>).renameSession === 'function'
      && ['forkSession', 'cloneSession', 'exportTranscript', 'setAgent']
        .every((name) => typeof (adapter as unknown as Record<string, unknown>)[name] !== 'function'));
  // The distinction between the two integration kinds, asserted rather than
  // assumed. `managedRuntime` means a runtime the broker OWNS as its own child
  // and may restart at will — Codex's daemon, OpenCode's serve. `kimi web` is
  // not that: it is a program the user may already be running, so it declares
  // `externalHost`, whose entire contract is that nothing is stopped without
  // proof this broker started it. Claiming the wrong one here would hand a
  // user's own server to code that restarts runtimes freely.
  const integration = (adapter as { integration?: Record<string, unknown> }).integration;
  check('adapter declares an EXTERNAL host, never a broker-owned managed runtime',
    integration?.managedRuntime === undefined
      && (integration?.externalHost as { managed?: unknown } | undefined)?.managed === true,
    JSON.stringify(integration));

  check('isAvailable follows the health contract', await adapter.isAvailable());

  const discovered = await adapter.discoverSessions();
  check('discovery paginates and stops at the bounded page ceiling',
    sessionPages > 1 && discovered.length === sessionPages,
    `pages=${sessionPages} sessions=${discovered.length}`);
  check('discovered rows are all observe-only',
    discovered.every((row) => row.attachMode === 'observe' && row.tool === 'kimi'));

  // A second roster read, kept here after the page-counting check above because
  // every sweep bumps the fixture's page counter. Nothing was created, so the
  // owned set is empty and every row maps foreign — unsupported for Drive, and
  // now carrying the takeover the user can authorize explicitly.
  const foreignRoster = await adapter.discoverSessions();
  check('every listed session maps foreign-shaped, with takeover advertised',
    foreignRoster.length > 0
      && foreignRoster.every((row) => row.attachMode === 'observe'
        && row.control?.drive.supported === false
        && row.control.drive.reason === 'kimi-terminal-owned'
        && row.control.drive.takeoverAvailable === true),
    foreignRoster.map((row) => `${row.attachMode}:${row.control?.drive.supported}`).join(','));

  // Several live servers on one home are NOT interchangeable (each owns
  // whichever sessions it loaded), so the adapter refuses instead of guessing.
  const twoLive: KimiInstanceScan = {
    live: [
      fixtureInstance,
      { ...fixtureInstance, port: listenPort + 1, serverId: 'another-server' },
    ],
    stale: 0,
    invalid: 0,
    truncated: false,
  };
  const ambiguous = new KimiAdapter({
    env: {}, homeDir: '/fixture/home',
    instanceScan: () => twoLive,
    readToken: () => 'fixture-token',
  });
  check('two live instances make the adapter unavailable', !(await ambiguous.isAvailable()));
  check('two live instances yield no sessions rather than one server\'s guess',
    (await ambiguous.discoverSessions()).length === 0);
  check('two live instances refuse attach',
    await ambiguous.attach(FIXTURE.sessionId).then(() => false, (error: Error) => /several Kimi servers/.test(error.message)));

  // The hidden-33rd-record shape on the ADAPTER paths: one visible live
  // server, truncation set — every consuming path refuses.
  const truncatedAdapter = new KimiAdapter({
    env: {}, homeDir: '/fixture/home',
    instanceScan: () => ({ ...scan, truncated: true }),
    readToken: () => 'fixture-token',
  });
  check('a truncated registry makes the adapter unavailable',
    !(await truncatedAdapter.isAvailable()));
  check('a truncated registry yields no sessions rather than one server\'s view',
    (await truncatedAdapter.discoverSessions()).length === 0);
  check('a truncated registry refuses attach',
    await truncatedAdapter.attach('any').then(() => false, (error) =>
      error instanceof Error && error.message.includes('partial view')));

  // A registry record proves only that SOME process holds the pid. The earliest
  // identity evidence available is the authenticated metadata, so a server whose
  // start time the record contradicts must refuse rather than read another
  // server's sessions. NOTE what an impostor is here and what it is not: a
  // registry `server_id` differing from the meta `server_id` is the NORMAL case
  // on every real host, so it is not evidence of anything.
  const impostor = new KimiAdapter({
    env: {}, homeDir: '/fixture/home',
    instanceScan: () => ({
      live: [{ ...fixtureInstance, startedAt: FIXTURE_RECORD.startedAt! - KIMI_STARTUP_BINDING_WINDOW_MS - 1 }],
      stale: 0, invalid: 0, truncated: false,
    }),
    readToken: () => 'fixture-token',
  });
  check('a server whose start time contradicts its registry record is unavailable',
    !(await impostor.isAvailable()));
  check('a contradicted start time refuses attach',
    await impostor.attach(FIXTURE.sessionId).then(() => false, (error: Error) => /registry record/.test(error.message)));

  // The gate must cover EVERY consuming path, not merely the first one checked.
  const verified = new KimiAdapter({
    env: {}, homeDir: '/fixture/home',
    instanceScan: () => scan,
    readToken: () => 'fixture-token',
  });
  const drop = (key: string) => (data: Record<string, unknown>) => {
    delete data[key];
    return data;
  };
  for (const field of ['server_id', 'server_version', 'started_at']) {
    metaPatch = drop(field);
    check(`a /meta without ${field} is unavailable, not trusted`, !(await verified.isAvailable()));
    check(`a /meta without ${field} yields no sessions — discovery cannot fail open`,
      (await verified.discoverSessions()).length === 0);
    check(`a /meta without ${field} refuses attach`,
      await verified.attach(FIXTURE.sessionId).then(() => false, (error: Error) => /cannot read/.test(error.message)));
  }

  metaPatch = (data) => ({ ...data, started_at: new Date(FIXTURE_RECORD.startedAt! - 1).toISOString() });
  check('a server started before its record is unavailable', !(await verified.isAvailable()));
  check('a server started before its record yields no sessions',
    (await verified.discoverSessions()).length === 0);
  check('a server started before its record refuses attach',
    await verified.attach(FIXTURE.sessionId).then(() => false, (error: Error) => /registry record/.test(error.message)));

  metaPatch = (data) => ({ ...data, server_version: '9.9.9' });
  check('a server whose version its record contradicts is unavailable', !(await verified.isAvailable()));
  check('a contradicted version refuses attach',
    await verified.attach(FIXTURE.sessionId).then(() => false, (error: Error) => /different version/.test(error.message)));

  metaPatch = (data) => ({ ...data, dangerous_bypass_auth: true });
  check('a server with its token gate disabled is unavailable — its answer proves nothing',
    !(await verified.isAvailable()));
  check('a token-gate-disabled server refuses attach',
    await verified.attach(FIXTURE.sessionId).then(() => false, (error: Error) => /token gate disabled/.test(error.message)));

  metaPatch = (data) => ({ ...data, server_id: 123 });
  check('a non-string server_id is refused', !(await verified.isAvailable()));
  metaPatch = undefined;
  check('the verified path still works once the captured record and metadata bind',
    (await verified.isAvailable()) && (await verified.discoverSessions()).length > 0);
  check('a healthy, supported host is never claimed as the adapter\'s readiness fault',
    (await verified.managedHostReadinessFault()).kind === 'host');

  // ── The supported ranges, on every consuming path ──────────────────────────
  //
  // A host whose registry record names a Kimi Code between the two ranges (the
  // captured record with only `host_version` moved) is refused on every path
  // from the record alone: the fake server must see NO request at all, not
  // even the identity probe.
  {
    const beyond = new KimiAdapter({
      env: {}, homeDir: '/fixture/home',
      instanceScan: () => ({ live: [{ ...fixtureInstance, hostVersion: '2.6.3' }], stale: 0, invalid: 0, truncated: false }),
      readToken: () => 'fixture-token',
    });
    const before = requests.length;
    check('a 2.6.3 host makes the adapter unavailable', !(await beyond.isAvailable()));
    check('a 2.6.3 host yields no sessions', (await beyond.discoverSessions()).length === 0);
    check('a 2.6.3 host cannot create', (await beyond.canCreateSession?.()) === false);
    const createRefused = await beyond.prepareCreateSession?.().then(() => undefined, (error: unknown) => error);
    check('a 2.6.3 host fails the create boundary with the typed 503, naming the range and doctor, not a retry',
      isSessionCreateTemporarilyUnavailableError(createRefused)
        && createRefused.detailCode === 'kimi-version-unsupported'
        && createRefused.message.includes('>= 0.35.0 and < 2.0.0, or >= 2.7.0')
        && /cosyncing doctor/.test(createRefused.message)
        && !/retry shortly/.test(createRefused.message),
      String((createRefused as Error | undefined)?.message));
    check('a 2.6.3 host refuses attach with the supported range',
      await beyond.attach(FIXTURE.sessionId).then(() => false, (error: Error) =>
        /does not support/.test(error.message) && error.message.includes('>= 0.35.0 and < 2.0.0, or >= 2.7.0')));
    check('a 2.6.3 host offers no model catalog', (await beyond.listModels?.())?.length === 0);
    check('a 2.6.3 host refuses a native rename',
      await beyond.renameSession(FIXTURE.sessionId, 'renamed').then(() => false, (error: Error) => /does not support/.test(error.message)));
    // Supervision is told the host is not the problem, so it neither stops a
    // host the operator runs nor cycles the same binary back up as 2.x.
    const fault = await beyond.managedHostReadinessFault();
    check('a 2.6.3 host is claimed as a contract fault, so supervision leaves it alone',
      fault.kind === 'adapter' && fault.remedy === 'contract' && fault.detail.includes('>= 0.35.0 and < 2.0.0, or >= 2.7.0'),
      JSON.stringify(fault));
    check('nothing at all reached the 2.6.3 host on any of those paths',
      requests.length === before, requests.slice(before).map((entry) => `${entry.method} ${entry.path}`).join(','));
  }

  // A 0.x host that announces the Kimi Agent Protocol in its metadata is
  // refused after that one read and before anything else.
  {
    metaPatch = (data) => ({ ...data, kimi_agent_protocol_version: '1.0.0' });
    const before = requests.length;
    check('a host announcing the Kimi Agent Protocol is unavailable', !(await verified.isAvailable()));
    check('...yields no sessions', (await verified.discoverSessions()).length === 0);
    check('...refuses attach, naming the protocol',
      await verified.attach(FIXTURE.sessionId).then(() => false, (error: Error) => /protocol cosyncing does not support/.test(error.message)));
    const fault = await verified.managedHostReadinessFault();
    check('...and is claimed as a contract fault',
      fault.kind === 'adapter' && fault.remedy === 'contract', JSON.stringify(fault));
    const reached = requests.slice(before).map((entry) => `${entry.method} ${entry.path}`);
    check('...after its metadata, nothing else was sent',
      reached.length > 0 && reached.every((entry) => entry === 'GET /api/v1/meta'), reached.join(','));
    metaPatch = undefined;
  }

  // A `kimi web` restarted under a live adapter. Every operation verifies the
  // answering server against the registry record on its own, so the new
  // generation is adopted immediately: no operation is spent refusing, and which
  // operation would have paid — an invisible availability poll, or the user's
  // attach — never becomes a coin flip.
  const restarting = new KimiAdapter({
    env: {}, homeDir: '/fixture/home',
    instanceScan: () => scan,
    readToken: () => 'fixture-token',
  });
  check('an adapter resolves the generation in front of it', await restarting.isAvailable());
  metaPatch = (data) => ({ ...data, server_id: `${String(data.server_id)}-restarted` });
  check('a restarted Kimi is adopted by the very next operation, not refused once first',
    await restarting.isAvailable());
  check('and by the one after it', await restarting.isAvailable());
  metaPatch = undefined;

  const noServer = new KimiAdapter({
    env: {}, homeDir: '/fixture/home',
    instanceScan: () => ({ live: [], stale: 1, invalid: 0, truncated: false }),
    readToken: () => undefined,
  });
  check('no running server yields no sessions and no availability',
    (await noServer.discoverSessions()).length === 0 && !(await noServer.isAvailable()));
  check('no running server refuses attach',
    await noServer.attach(FIXTURE.sessionId).then(() => false, (error: Error) => /no local Kimi server/.test(error.message)));

  // A FOREIGN session (nothing here created it) refuses a live attach with the
  // TYPED conflict, so the broker can relay a structured `attach-conflict` and
  // fall back to Observe on the same socket instead of surfacing a generic
  // socket failure.
  check('a live attach on a foreign session raises the typed ownership conflict',
    await adapter.attach(FIXTURE.sessionId, 'live').then(() => 'resolved', (error: unknown) =>
      isOwnershipConflictError(error) && error.conflict === 'kimi-foreign-session' ? 'conflict' : String(error))
      === 'conflict');
  check('attach still refuses resume outright',
    await adapter.attach(FIXTURE.sessionId, 'resume').then(() => false, (error: Error) =>
      !isOwnershipConflictError(error) && /resume/.test(error.message)));

  // ── Native rename through the profile route ───────────────────────────────
  //
  // The broker's rename endpoint passes a title, or null when the user clears
  // a display-title override. Null has no native expression (the profile schema
  // requires a non-empty string), so clearing leaves the native title alone.
  //
  // The rename block runs LAST among the server-consuming checks: it is the one
  // path here allowed to POST, and the GET-only audit below is taken over the
  // requests that precede it.
  const getOnlyRequestCount = requests.length;
  {
    const renamed = await adapter.renameSession(FIXTURE.sessionId, 'Renamed from cosyncing');
    const post = profilePosts.at(-1);
    check('rename posts the title to the session profile route',
      post?.id === FIXTURE.sessionId && post.title === 'Renamed from cosyncing',
      JSON.stringify(post));
    check('rename returns the session info patched to the accepted title',
      !!renamed && renamed.id === FIXTURE.sessionId && renamed.title === 'Renamed from cosyncing'
        && renamed.tool === 'kimi' && renamed.cwd === '/fixture/workspace',
      JSON.stringify(renamed));

    const beforeClear = profilePosts.length;
    const cleared = await adapter.renameSession(FIXTURE.sessionId, null);
    check('clearing an alias does not assign a project name to the native session',
      cleared === undefined && profilePosts.length === beforeClear);

    // An unknown session has no cwd on record: nothing honest to write, so the
    // call is a no-op rather than a guess at a title.
    const beforeUnknown = profilePosts.length;
    const unknown = await adapter.renameSession('session-not-listed', null);
    check('clearing the title of an unlisted session writes nothing',
      unknown === undefined && profilePosts.length === beforeUnknown);

    const down = new KimiAdapter({
      env: {}, homeDir: '/fixture/home',
      instanceScan: () => ({ live: [], stale: 1, invalid: 0, truncated: false }),
      readToken: () => undefined,
    });
    check('rename with no running server refuses',
      await down.renameSession(FIXTURE.sessionId, 'x').then(() => false, (error: Error) =>
        /no local Kimi server/.test(error.message)));
  }

  // ── The upload write door, against the same fake server ──────────────────
  //
  // Exercised DIRECTLY (not through an adapter): the connection-level assembly
  // — broker-staged bytes in, a `file` content part out — is pinned in the
  // drive suite; what belongs here is the door itself, one multipart POST with
  // the part's filename and content-type carrying the name and media type.
  {
    const door = new KimiDriveHttp({ baseUrl, token: 'fixture-token' });
    const outcome = await door.uploadFile({
      name: 'notes.txt', mediaType: 'text/plain',
      bytes: new TextEncoder().encode('hello from the upload door'),
    });
    const upload = uploadPosts.at(-1);
    check('upload posts one multipart file field to /api/v1/files',
      upload?.name === 'notes.txt' && upload.mediaType.split(';')[0] === 'text/plain'
        && upload.text === 'hello from the upload door',
      JSON.stringify(upload));
    check('upload returns the server FileMeta with the file id the prompt part needs',
      outcome.code === 0
        && (outcome.data as { id?: unknown })?.id === 'file_fixture_1'
        && (outcome.data as { size?: unknown })?.size === 'hello from the upload door'.length,
      JSON.stringify(outcome.data));
  }

  // The whole K1 surface — availability, discovery, observe attach, history —
  // ran above the rename block. None of it may have issued anything but a GET:
  // the write door is reachable only from a drive connection on an owned
  // session (and the reviewed rename hook), and this adapter never created one.
  check('the fake server saw only GET requests before the rename block',
    getOnlyRequestCount > 0
      && requests.slice(0, getOnlyRequestCount).every((entry) => entry.method === 'GET'),
    `${getOnlyRequestCount} requests`);
  check('the only POSTs the fake server ever saw are the profile renames and the upload-door test',
    requests.slice(getOnlyRequestCount).filter((entry) => entry.method !== 'GET')
      .every((entry) => entry.method === 'POST'
        && (entry.path.endsWith('/profile') || entry.path === '/api/v1/files'))
      && profilePosts.length === 1 && uploadPosts.length === 1,
    requests.slice(getOnlyRequestCount).filter((entry) => entry.method !== 'GET')
      .map((entry) => `${entry.method} ${entry.path}`).join(','));
} catch (error) {
  check('test harness completed', false, error instanceof Error ? error.message : String(error));
} finally {
  server.stop(true);
}

// ── 9. The Kimi Agent Protocol (Kimi Code 2.7+), against the 2.7.2 capture ──
//
// Both wires are kept, and the one a server speaks is chosen from its
// `/api/v1/meta`. On KAP the 0.x-shaped connections are kept and the
// transport is translated at its three seams — the read door and the socket
// (`kap.ts`), and the write door (`drive-http.ts`). Every answer below is what
// a real Kimi Code 2.7.2 server answered (fixtures/kimi-2.7.2.json, scrubbed),
// served or replayed verbatim; what is asserted is what the 0.x surface
// receives after translation, read through the same mappers the connections
// use. Section 9h replays a second capture from the same version
// (fixtures/kimi-2.7.2-tasks.json) the same way.

interface KapExchange { method: string; path: string; httpStatus: number; body?: unknown; response: Record<string, unknown> }
interface KapFrameRow { dir: string; frame?: Record<string, unknown>; code?: number }
const KAP = await Bun.file(new URL('./fixtures/kimi-2.7.2.json', import.meta.url)).json() as {
  kimiVersion: string;
  sessionId: string;
  failedSessionId: string;
  lockedSessionId: string;
  instanceRecord: Record<string, unknown>;
  rest: Record<string, Record<string, unknown> | undefined>;
  ws: Record<string, KapFrameRow[] | undefined>;
};
/** A captured exchange; `meta` and `models` were captured as bare envelopes. */
const kapExchange = (key: string): KapExchange => {
  const entry = KAP.rest[key];
  if (!entry) throw new Error(`the 2.7.2 fixture has no rest.${key}`);
  return 'response' in entry
    ? entry as unknown as KapExchange
    : { method: 'GET', path: '', httpStatus: 200, response: entry };
};
const kapServe = (key: string): Response => {
  const exchange = kapExchange(key);
  return Response.json(exchange.response, { status: exchange.httpStatus });
};
const KAP_LIVE = KAP.sessionId;
const KAP_FAILED = KAP.failedSessionId;
const KAP_LOCKED = KAP.lockedSessionId;
const KAP_APPROVAL_ID = 'approval_ef926868-8f8b-4efa-8fb2-9055513707b0';
const KAP_QUESTION_ID = 'question_e4a132db-bc50-41d1-b7ad-06de25205563';
const KAP_DISMISSED_ID = 'question_2ae05e8c-9a06-4a25-9606-a8c83cd82641';

/**
 * The second 2.7.2 capture (fixtures/kimi-2.7.2-tasks.json), from the same
 * server version and scrubbed the same way, one session per conversation:
 * background shell tasks (one completed, one failed), a foreground and a
 * detached subagent, a two-member swarm, plan reviews, a prompt promoted into
 * a running turn, and a turn the provider refused.
 */
const KAP_TASKS = await Bun.file(new URL('./fixtures/kimi-2.7.2-tasks.json', import.meta.url)).json() as {
  kimiVersion: string;
  sessions: Record<string, string | undefined>;
  rest: Record<string, KapExchange | undefined>;
  ws: Record<string, KapFrameRow[] | undefined>;
};
const kapTaskExchange = (key: string): KapExchange => {
  const entry = KAP_TASKS.rest[key];
  if (!entry) throw new Error(`the 2.7.2 task fixture has no rest.${key}`);
  return entry;
};
const kapTaskServe = (key: string): Response => {
  const exchange = kapTaskExchange(key);
  return Response.json(exchange.response, { status: exchange.httpStatus });
};
const kapTaskSession = (key: string): string => {
  const id = KAP_TASKS.sessions[key];
  if (!id) throw new Error(`the 2.7.2 task fixture has no session ${key}`);
  return id;
};
const kapTaskFrames = (key: string): KapFrameRow[] => {
  const frames = KAP_TASKS.ws[key];
  if (!frames) throw new Error(`the 2.7.2 task fixture has no ws.${key}`);
  return frames;
};
/**
 * Mode switching on a real Kimi Code 2.9.1 server (fixtures/kimi-modes.json,
 * the `kap` half): plan mode switched on and off through the profile route,
 * whose answers carry the agent state, and the model catalog.
 */
const KAP_MODES = (await Bun.file(new URL('./fixtures/kimi-modes.json', import.meta.url)).json() as {
  kap: { kimiVersion: string; rest: Record<string, KapExchange | undefined> };
}).kap;
const kapModesExchange = (key: string): KapExchange => {
  const entry = KAP_MODES.rest[key];
  if (!entry) throw new Error(`the mode fixture has no kap.rest.${key}`);
  return entry;
};
const KAP_BGSHELL = kapTaskSession('bgshell');
const KAP_BGFAIL = kapTaskSession('bgfail');
const KAP_AGENTFG = kapTaskSession('agentfg');
const KAP_AGENTBG = kapTaskSession('agentbg');
const KAP_SWARM = kapTaskSession('swarm');
const KAP_PLAN = kapTaskSession('plan');
const KAP_PLAN_ONE = kapTaskSession('planOneOption');
const KAP_PLAN_REJECT = kapTaskSession('planReject');
const KAP_PROMOTE = kapTaskSession('promote');
const KAP_REFUSED = kapTaskSession('fail');
/** Each session's turn read, as captured once its conversation had ended. */
const KAP_TASK_TURNS: ReadonlyArray<readonly [string, string]> = [
  [KAP_BGSHELL, 'bgshellTurns'], [KAP_BGFAIL, 'bgfailTurns'], [KAP_AGENTFG, 'agentfgTurns'],
  [KAP_AGENTBG, 'agentbgTurns'], [KAP_SWARM, 'swarmTurns'], [KAP_PLAN, 'planTurns'],
  [KAP_PLAN_REJECT, 'planRejectTurns'], [KAP_PROMOTE, 'promoteTurns'], [KAP_REFUSED, 'failTurns'],
];
const KAP_TASK_SESSIONS = [
  KAP_BGSHELL, KAP_BGFAIL, KAP_AGENTFG, KAP_AGENTBG, KAP_SWARM,
  KAP_PLAN, KAP_PLAN_ONE, KAP_PLAN_REJECT, KAP_PROMOTE, KAP_REFUSED,
];
/**
 * Serve the refused session's history as it stood before its one turn ran:
 * no turns, as the socket's opening `turns` frame reported (captured).
 */
let kapRefusedBeforeTurn = false;
/** Which captured answer a prompt to the steered session gets: queued behind the running turn, or running. */
let kapPromptAnswer = 'promoteQueue';
/** Which captured promotion answer: promoted, or not pending (40402) because the turn already took it. */
let kapSteerAnswer = 'promoteSteer';

const kapRequests: Array<{ method: string; path: string; query: URLSearchParams; body?: unknown }> = [];
/** Which captured interaction list the live session answers with. */
let kapInteractions = 'interactionsEmpty';
/** Which captured `:cancel` answer: a running turn's, or an idle session's. */
let kapCancel = 'cancel';
/**
 * Serve the live session's history as the three pages the capture paged
 * through (the newest two turns, the two before them, the first two) instead
 * of the whole-history page.
 */
let kapPagedHistory = false;

const kapServer = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname);
    let body: unknown;
    if (request.method === 'POST' && (request.headers.get('content-type') ?? '').includes('application/json')) {
      body = await request.json().catch(() => undefined);
    }
    kapRequests.push({ method: request.method, path, query: url.searchParams, ...(body !== undefined ? { body } : {}) });
    if (path === '/api/v1/healthz') return kapServe('healthz');
    if (request.headers.get('authorization') !== 'Bearer fixture-token') return new Response('unauthorized', { status: 401 });
    if (request.method === 'GET') {
      if (path === '/api/v1/meta') return kapServe('meta');
      if (path === '/api/v1/models') return kapServe('models');
      if (path === '/api/v1/sessions') return kapServe('sessionsList');
      if (path === `/api/v1/sessions/${KAP_LIVE}`) return kapServe('sessionGet');
      if (path === `/api/v1/sessions/${KAP_FAILED}`) return kapServe('sessionFailed');
      if (path === `/api/v1/sessions/${KAP_LIVE}/interactions`) return kapServe(kapInteractions);
      if (path === `/api/v1/sessions/${KAP_FAILED}/agents/main/turns`) return kapServe('turnsFailed');
      if (path === `/api/v1/sessions/${KAP_LIVE}/agents/main/turns`) {
        if (!kapPagedHistory) return kapServe('turnsAttach');
        const before = url.searchParams.get('before_ordinal');
        if (before === null) return kapServe('turnsLatest');
        if (before === '4') return kapServe('turnsOlder');
        if (before === '2') return kapServe('turnsApproval');
      }
      const taskTurns = KAP_TASK_TURNS.find(([sessionId]) => path === `/api/v1/sessions/${sessionId}/agents/main/turns`);
      if (taskTurns) {
        if (taskTurns[0] === KAP_REFUSED && kapRefusedBeforeTurn) {
          return Response.json({ ...kapTaskExchange('failTurns').response, data: { turns: [], has_more: false } });
        }
        return kapTaskServe(taskTurns[1]);
      }
      if (path === `/api/v1/sessions/${KAP_REFUSED}`) return kapTaskServe('failSession');
      if (path === `/api/v1/sessions/${KAP_BGSHELL}`) {
        // No session read was captured for this conversation; the `:wait`
        // answer carries the session row (captured while the task ran).
        const wait = kapTaskExchange('bgshellWaitWhileRunning').response as { data?: { session?: unknown } };
        return Response.json({ code: 0, msg: 'success', data: wait.data?.session });
      }
      if (path === `/api/v1/sessions/${KAP_PLAN}/interactions`) return kapTaskServe('planInteractions');
      if (path === `/api/v1/sessions/${KAP_PLAN_ONE}/interactions`) return kapTaskServe('planOneOptionInteractions');
      if (KAP_TASK_SESSIONS.some((sessionId) => path === `/api/v1/sessions/${sessionId}/interactions`)) {
        return kapServe('interactionsEmpty');
      }
      // The 0.x routes are gone on 2.7.2 (captured 404s). Answering them the
      // way the real server does makes an untranslated read fail visibly.
      if (path === '/api/v2/sessions') return kapServe('oldV2Sessions');
      if (/\/(approvals|questions|messages|status|goal)$/.test(path)) return kapServe('oldApprovals');
      return kapServe('sessionUnknown');
    }
    if (request.method === 'POST') {
      if (path === '/api/v1/sessions') return kapServe('createSession');
      const target = path.match(/^\/api\/v1\/sessions\/([^/:]+)(?::(\w+))?(?:\/(.+))?$/);
      if (target) {
        const [, sessionId, action, tail] = target;
        if (action === 'cancel') return kapServe(kapCancel);
        if (action === 'abort') return kapServe('oldAbort');
        if (sessionId === KAP_PROMOTE && tail === 'prompts') return kapTaskServe(kapPromptAnswer);
        if (sessionId === KAP_PROMOTE && tail === 'prompts:steer') return kapTaskServe(kapSteerAnswer);
        if (sessionId === KAP_PLAN_ONE && tail?.startsWith('interactions/')) return kapTaskServe('planOneOptionRespond');
        if (sessionId === KAP_PLAN_REJECT && tail?.startsWith('interactions/')) return kapTaskServe('planRejectRespond');
        if (tail === 'prompts') return kapServe(sessionId === KAP_LOCKED ? 'promptWhileLocked' : 'submitPrompt');
        if (tail === 'profile') {
          // A plan-mode switch gets the 2.9.1 server's own answer to that switch.
          const planMode = (body as { agent_config?: { plan_mode?: unknown } } | undefined)?.agent_config?.plan_mode;
          if (typeof planMode === 'boolean') {
            const exchange = kapModesExchange(planMode ? 'profilePlanOn' : 'profilePlanOff');
            return Response.json(exchange.response, { status: exchange.httpStatus });
          }
          return kapServe(sessionId === KAP_LOCKED ? 'renameWhileLocked' : 'rename');
        }
        if (tail?.startsWith('interactions/')) {
          const answer = body as { kind?: unknown; decision?: unknown; dismissed?: unknown } | undefined;
          if (answer?.kind === 'approval') return kapServe(answer.decision === 'rejected' ? 'approvalReject' : 'approvalApprove');
          if (answer?.kind === 'question') return kapServe(answer.dismissed === true ? 'questionDismiss' : 'questionAnswer');
          return kapServe('interactionUnknown');
        }
      }
    }
    return new Response('method not allowed', { status: 405 });
  },
});
const kapPort = kapServer.port ?? 0;
const kapBaseUrl = `http://127.0.0.1:${kapPort}`;
const KAP_RECORD = decodeKimiInstanceRecord(KAP.instanceRecord)!;
// The captured registry record with only its address redirected at the fake.
const kapScan: KimiInstanceScan = {
  live: [{
    baseUrl: kapBaseUrl,
    port: kapPort,
    pid: KAP_RECORD.pid,
    serverId: KAP_RECORD.serverId,
    hostVersion: KAP_RECORD.hostVersion,
    startedAt: KAP_RECORD.startedAt,
    product: KAP_RECORD.product,
  }],
  stale: 0,
  invalid: 0,
  truncated: false,
};

/** The socket under the KAP shim: what the shim sends, and a way to play server frames into it. */
class KapWire implements KimiSocketLike {
  readonly sent: Array<Record<string, unknown>> = [];
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  send(data: string): void { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  close(): void { this.fire('close', {}); }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  fire(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
  deliver(frame: unknown): void { this.fire('message', { data: JSON.stringify(frame) }); }
}

/**
 * One captured socket conversation through the shim, exactly as a connection
 * holds it: the connection's 0.x opening frames go out, the captured server
 * frames come back in order (the subscribe `response` re-keyed to the request
 * id the shim minted), and every frame the connection would receive is kept.
 */
function kapReplay(hub: KimiKapHub, sequence: KapFrameRow[] | undefined, sessionId: string): {
  wire: KapWire;
  socket: KimiSocketLike;
  received: Array<Record<string, unknown>>;
} {
  if (!sequence) throw new Error('the 2.7.2 fixture is missing a socket sequence');
  const wire = new KapWire();
  const socket = hub.socketFactory(() => wire)(`${kapBaseUrl.replace(/^http/, 'ws')}/api/v1/ws`, 'fixture-token');
  const received: Array<Record<string, unknown>> = [];
  socket.addEventListener('message', (event) => {
    received.push(JSON.parse(String((event as { data?: unknown }).data)) as Record<string, unknown>);
  });
  socket.send(JSON.stringify({ type: 'client_hello', id: 'hello', payload: { client_id: 'cosyncing' } }));
  socket.send(JSON.stringify({ type: 'subscribe', id: 'subscribe', payload: { session_ids: [sessionId], cursors: {} } }));
  socket.send(JSON.stringify({ type: 'subscribe_v2', id: 'subscribe-v2', payload: { session_id: sessionId, transcript: {} } }));
  const requestId = wire.sent.find((frame) => frame.type === 'subscribe')?.request_id;
  for (const row of sequence) {
    if (row.dir !== 'in' || !row.frame) continue;
    wire.deliver(row.frame.type === 'response' ? { ...row.frame, request_id: requestId } : row.frame);
  }
  return { wire, socket, received };
}
const kapEvents = (received: Array<Record<string, unknown>>): Array<Record<string, unknown>> =>
  received.filter((frame) => frame.type !== 'ack' && frame.type !== 'ping');
const kapPayloads = (events: Array<Record<string, unknown>>, type: string): Array<Record<string, unknown>> =>
  events.filter((frame) => frame.type === type).map((frame) => frame.payload as Record<string, unknown>);

try {
  // ── 9a. The gate, the roster, the catalog, rename and create ──────────────
  const kapWires: KapWire[] = [];
  const kapAdapter = new KimiAdapter({
    env: {},
    homeDir: '/fixture/home',
    instanceScan: () => kapScan,
    readToken: () => 'fixture-token',
    observe: {
      socketFactory: () => {
        const wire = new KapWire();
        kapWires.push(wire);
        return wire;
      },
      setInterval: () => 1,
      clearInterval: () => {},
    },
  });
  check('a 2.7.2 host whose metadata announces KAP 1.0.0 is available', await kapAdapter.isAvailable());
  check('...and is never claimed as the adapter\'s readiness fault',
    (await kapAdapter.managedHostReadinessFault()).kind === 'host');

  const kapRoster = await kapAdapter.discoverSessions();
  const kapListed = (kapExchange('sessionsList').response.data as { items: Array<{ id: string; title: string }> }).items;
  check('the KAP roster lists every session the server lists, in its workspace, idle and observe-only',
    kapRoster.length === kapListed.length
      && kapListed.every((row) => kapRoster.some((session) => session.id === row.id
        && (row.title === '' || session.title === row.title)
        && session.cwd === '/fixture/workspace'
        && session.status === 'idle'
        && session.attachMode === 'observe')),
    kapRoster.map((session) => `${session.id}:${session.title}:${session.status}:${session.cwd}`).join(','));
  check('the roster is read from the KAP listing, never from the 0.x routes',
    kapRequests.some((entry) => entry.method === 'GET' && entry.path === '/api/v1/sessions'
      && entry.query.get('archived') === 'false' && entry.query.get('sort') === 'updated_at_desc')
      && !kapRequests.some((entry) => entry.path === '/api/v2/sessions'),
    kapRequests.map((entry) => `${entry.method} ${entry.path}`).join(','));

  const kapModels = await kapAdapter.listModels?.() ?? [];
  check('the model catalog keeps its shape on KAP',
    kapModels.length === 1
      && kapModels[0]?.modelID === 'vllm/qwen3.8-flash-next'
      && kapModels[0]?.label === 'Qwen 3.8 Flash Next'
      && (kapModels[0]?.reasoningEfforts ?? []).map((effort) => effort.effort).join(',') === 'low,medium,high',
    JSON.stringify(kapModels));
  check('...and each option carries the window the catalog states for it (`max_context_size`)',
    kapModels[0]?.contextWindow === 262_144, JSON.stringify(kapModels[0]));
  const laterCatalog = mapKimiModelCatalog(kapModesExchange('models').response.data);
  check('...which the 2.9.1 catalog still states the same way',
    laterCatalog.length === 1 && laterCatalog[0]?.contextWindow === 262_144, JSON.stringify(laterCatalog));

  const kapPosts = () => kapRequests.filter((entry) => entry.method === 'POST');
  const renamed = await kapAdapter.renameSession(KAP_LIVE, 'kap live');
  check('a native rename posts the title to the KAP profile route',
    kapPosts().at(-1)?.path === `/api/v1/sessions/${KAP_LIVE}/profile`
      && JSON.stringify(kapPosts().at(-1)?.body) === JSON.stringify({ title: 'kap live' })
      && !!renamed && renamed.title === 'kap live',
    JSON.stringify(kapPosts().at(-1)));
  const lockedRename = await kapAdapter.renameSession(KAP_LOCKED, 'renamed while locked')
    .then(() => undefined, (error: Error) => error);
  check('a rename of a session another Kimi process holds fails with the server\'s own reason',
    !!lockedRename && /in use by another Kimi Code/.test(lockedRename.message), lockedRename?.message);

  const created = await kapAdapter.createSession?.({ directory: '/fixture/workspace', title: 'kap live' });
  check('create sends the workspace as KAP\'s top-level cwd',
    kapPosts().at(-1)?.path === '/api/v1/sessions'
      && JSON.stringify(kapPosts().at(-1)?.body) === JSON.stringify({ title: 'kap live', cwd: '/fixture/workspace' }),
    JSON.stringify(kapPosts().at(-1)?.body));
  check('the created session maps from KAP\'s flat row: id, workspace, idle, drivable',
    created?.id === KAP_LIVE && created.cwd === '/fixture/workspace' && created.status === 'idle'
      && created.control?.drive.supported === true,
    JSON.stringify(created));

  // ── 9b. An observe attach: history, and a live card through the shim ──────
  {
    kapInteractions = 'interactionsApproval';
    const observed = await kapAdapter.attach(KAP_LIVE);
    const seen: AgentMessage[] = [];
    observed.subscribe((message) => seen.push(message));
    const history = await observed.getHistory();
    const users = history.filter((message): message is Extract<AgentMessage, { type: 'user-message' }> =>
      message.type === 'user-message').map((message) => message.text);
    const outputs = history.filter((message): message is Extract<AgentMessage, { type: 'model-output' }> =>
      message.type === 'model-output').map((message) => message.text ?? '');
    const toolResults = history.filter((message): message is Extract<AgentMessage, { type: 'tool-result' }> =>
      message.type === 'tool-result');
    check('attach history folds the KAP turns into the session\'s prompts, oldest first',
      users[0] === 'Reply with the single word: pong'
        && users.some((text) => text.startsWith('Write the numbers from 1 to 400'))
        && users.indexOf('Reply with the single word: pong') < users.findIndex((text) => text.startsWith('What colour is the attached image')),
      JSON.stringify(users));
    check('...with the model\'s replies and reasoning',
      outputs.some((text) => text.includes('pong')) && outputs.some((text) => text.includes('kap-approval-one'))
        && history.some((message) => message.type === 'thinking'),
      JSON.stringify(outputs));
    check('...with the tool calls and their results, a rejected call\'s result marked as an error',
      history.filter((message) => message.type === 'tool-call' && message.toolName === 'Bash').length === 2
        && toolResults.some((message) => message.isError === true && String(message.result).includes('rejected the approval request'))
        && toolResults.some((message) => message.isError !== true && String(message.result).includes('kap-approval-one')),
      JSON.stringify(toolResults.map((message) => [message.isError, message.result])));
    check('...and the attached image and file as the sent image and the attached-file notice',
      history.some((message) => message.type === 'file-artifact' && message.mimeType === 'image/png'
        && typeof message.url === 'string' && message.url.startsWith('data:image/png;base64,'))
        && users.includes('Attached file "kap-note.txt" (text/plain, 48 bytes)'),
      JSON.stringify(history.filter((message) => message.type === 'file-artifact')));
    check('the history is read from the KAP turns route, in pages of whole turns',
      kapRequests.some((entry) => entry.path === `/api/v1/sessions/${KAP_LIVE}/agents/main/turns`
        && entry.query.get('page_size') === '4')
        && !kapRequests.some((entry) => /\/(messages|approvals|questions|status|goal)$/.test(entry.path)),
      kapRequests.filter((entry) => entry.method === 'GET').map((entry) => `${entry.path}?${entry.query}`).join(','));

    const wire = kapWires.at(-1);
    wire?.fire('open', {});
    const subscribe = wire?.sent[0];
    check('the connection\'s opening frames reach KAP as one subscribe carrying a request id, nothing else',
      wire?.sent.length === 1 && subscribe?.type === 'subscribe' && subscribe.session_id === KAP_LIVE
        && typeof subscribe.request_id === 'string',
      JSON.stringify(wire?.sent));
    const pending = KAP.ws.approval?.find((row) => row.frame?.type === 'interaction' && row.frame.status === 'pending')?.frame;
    wire?.deliver({ type: 'response', request_id: subscribe?.request_id, code: 0 });
    wire?.deliver(pending);
    const card = seen.find((message): message is Extract<AgentMessage, { type: 'permission-request' }> =>
      message.type === 'permission-request');
    check('a pending KAP approval reaches an observer as the existing read-only approval card',
      card?.requestId === KAP_APPROVAL_ID && card.readOnly === true && card.toolName === 'Bash',
      JSON.stringify(card));
    await observed.close();
    kapInteractions = 'interactionsEmpty';
  }

  // ── 9c. The read door, directly ──────────────────────────────────────────
  const hub = new KimiKapHub();
  hub.noteVerified(kapBaseUrl, 'kap', 'api-generation');
  const kapHttp = new KimiReadOnlyHttp({ baseUrl: kapBaseUrl, token: 'fixture-token' }).speaking(hub.translator());

  const listing = await kapHttp.getJson<KimiV2SessionPage>('/api/v2/sessions', { page_size: 50, 'meta.archived': 'false' });
  const listed = listing.ok ? mapKimiSessionPage(listing.data).sessions : [];
  check('the 0.x listing read is answered from the KAP listing, every row mapped',
    listed.length === kapListed.length && listed.every((session) => session.cwd === '/fixture/workspace'),
    JSON.stringify(listed.map((session) => session.id)));
  const recent = await kapHttp.getJson<{ items: unknown[]; has_more: boolean }>('/api/v2/sessions', {
    page_size: 50, 'meta.archived': 'false', 'meta.updated_after': Date.parse('2026-11-24T08:19:00.000Z'),
  });
  check('the 0.x updated-after bound is applied to the KAP rows',
    recent.ok && recent.data.items.length === 2 && recent.data.has_more === false,
    recent.ok ? String(recent.data.items.length) : recent.reason);

  kapPagedHistory = true;
  const turnReads: string[] = [];
  const pageEdges: string[] = [];
  let beforeId: string | undefined;
  for (let page = 0; page < 4; page += 1) {
    const before = kapRequests.length;
    const result = await kapHttp.getJson<{ items: Array<{ id: string }>; has_more: boolean }>(
      `/api/v1/sessions/${KAP_LIVE}/messages`,
      { page_size: 100, ...(beforeId ? { before_id: beforeId } : {}) },
    );
    turnReads.push(...kapRequests.slice(before).map((entry) => entry.query.toString()));
    if (!result.ok) break;
    const items = result.data.items;
    pageEdges.push(`${items[0]?.id}..${items.at(-1)?.id}:${result.data.has_more}`);
    if (!result.data.has_more || items.length === 0) break;
    beforeId = items.at(-1)?.id;
  }
  kapPagedHistory = false;
  check('the 0.x history walk pages KAP turns newest first, continuing from the oldest turn it holds',
    JSON.stringify(turnReads) === JSON.stringify(['page_size=4', 'page_size=4&before_ordinal=4', 'page_size=4&before_ordinal=2'])
      && JSON.stringify(pageEdges) === JSON.stringify([
        '727639a0-8826-4e5d-ae90-1bd3935acfb3:1..cancel-1:true',
        '66d6df6d-1e00-458c-8db7-ccadeccf3ba5:1..question-1:true',
        '4118522b-8b0e-4dba-aec1-fa84f0bb91d4:1..live-1:false',
      ]),
    `${JSON.stringify(turnReads)} ${JSON.stringify(pageEdges)}`);
  const readsBeforeStale = kapRequests.length;
  const stale = await kapHttp.getJson<{ items: unknown[]; has_more: boolean }>(
    `/api/v1/sessions/${KAP_LIVE}/messages`, { page_size: 100, before_id: 'never-issued' });
  check('a continuation this side never issued ends the walk, without a request',
    stale.ok && stale.data.items.length === 0 && stale.data.has_more === false && kapRequests.length === readsBeforeStale);

  kapInteractions = 'interactionsApproval';
  const approvals = await kapHttp.getJson<{ items: unknown[] }>(`/api/v1/sessions/${KAP_LIVE}/approvals`, { status: 'pending' });
  const noQuestions = await kapHttp.getJson<{ items: unknown[] }>(`/api/v1/sessions/${KAP_LIVE}/questions`, { status: 'pending' });
  const approvalCard = approvals.ok ? mapKimiApprovalRequest(approvals.data.items[0], false) : undefined;
  check('pending KAP approvals read as the 0.x approval list and map to the existing card',
    approvals.ok && approvals.data.items.length === 1
      && approvalCard?.requestId === KAP_APPROVAL_ID && approvalCard.toolName === 'Bash'
      && approvalCard.title === 'Bash — Running: echo kap-approval-one'
      && noQuestions.ok && noQuestions.data.items.length === 0,
    JSON.stringify(approvalCard));
  kapInteractions = 'interactionsQuestion';
  const questions = await kapHttp.getJson<{ items: unknown[] }>(`/api/v1/sessions/${KAP_LIVE}/questions`, { status: 'pending' });
  const pendingQuestion = questions.ok ? mapKimiQuestionRequest(questions.data.items[0], false) : undefined;
  check('pending KAP questions read as the 0.x question list, keeping the native item and option ids',
    pendingQuestion?.message.requestId === KAP_QUESTION_ID
      && pendingQuestion.message.questions[0]?.question === 'Which colour do you prefer?'
      && pendingQuestion.record.items[0]?.id === 'q_0'
      && pendingQuestion.record.items[0]?.options.map((option) => `${option.id}:${option.label}`).join(',') === 'opt_0_0:Red,opt_0_1:Blue',
    JSON.stringify(pendingQuestion?.record));
  kapInteractions = 'interactionsEmpty';

  const statusBefore = await kapHttp.getJson<unknown>(`/api/v1/sessions/${KAP_LIVE}/status`);
  const goalBefore = await kapHttp.getJson<unknown>(`/api/v1/sessions/${KAP_LIVE}/goal`);
  check('status and goal are refused, never invented, until the session\'s socket has spoken',
    !statusBefore.ok && !goalBefore.ok);

  // ── 9d. The socket shim, replaying the captured conversations ─────────────
  const approval = kapReplay(hub, KAP.ws.approval, KAP_LIVE);
  check('the 0.x opening frames reach KAP as one subscribe with a request id; hello and subscribe_v2 are not sent',
    approval.wire.sent.length === 1 && approval.wire.sent[0]?.type === 'subscribe'
      && approval.wire.sent[0]?.session_id === KAP_LIVE && typeof approval.wire.sent[0]?.request_id === 'string',
    JSON.stringify(approval.wire.sent));
  const ack = approval.received[0];
  const ackPayload = ack?.payload as { accepted?: unknown; cursors?: Record<string, { seq?: unknown; epoch?: unknown }> } | undefined;
  check('the KAP subscribe response becomes the 0.x ack, carrying this session\'s cursor',
    ack?.type === 'ack' && ack.id === 'subscribe' && ack.code === 0
      && JSON.stringify(ackPayload?.accepted) === JSON.stringify([KAP_LIVE])
      && ackPayload?.cursors?.[KAP_LIVE]?.epoch === 'kap:api-generation',
    JSON.stringify(ack));
  const approvalEvents = kapEvents(approval.received);
  check('every translated event is a 0.x envelope on this session, rising seq, the server generation as its epoch',
    approvalEvents.length > 0 && approvalEvents.every((frame, index) => frame.session_id === KAP_LIVE
      && frame.epoch === 'kap:api-generation'
      && typeof frame.seq === 'number'
      && (index === 0 || (frame.seq as number) > (approvalEvents[index - 1]!.seq as number))
      && (frame.payload as { agentId?: unknown }).agentId === 'main'),
    JSON.stringify(approvalEvents.map((frame) => [frame.type, frame.seq])));
  const approvalTypes = approvalEvents.map((frame) => String(frame.type));
  check('approvals arrive as the 0.x request/resolution pairs with their decisions',
    JSON.stringify(approvalTypes.filter((type) => type.startsWith('event.approval'))) === JSON.stringify([
      'event.approval.requested', 'event.approval.resolved', 'event.approval.requested', 'event.approval.resolved',
    ])
      && kapPayloads(approvalEvents, 'event.approval.resolved').map((payload) => payload.decision).join(',') === 'approved,rejected',
    approvalTypes.join(','));
  const liveCard = mapKimiApprovalRequest(kapPayloads(approvalEvents, 'event.approval.requested')[0], false);
  check('...and a requested payload maps to the existing approval card',
    liveCard?.requestId === KAP_APPROVAL_ID && liveCard.toolName === 'Bash', JSON.stringify(liveCard));
  const runStates = kapPayloads(approvalEvents, 'event.session.work_changed').map((payload) => mapKimiWorkChanged(payload));
  check('the session frames drive the 0.x run state: idle, working, held on each approval, idle at the end',
    runStates[0] === 'idle' && runStates.includes('working') && runStates.filter((state) => state === 'needs-input').length === 2
      && runStates.at(-1) === 'idle',
    runStates.join(','));
  const approvalEnded = kapPayloads(approvalEvents, 'turn.ended')[0];
  check('the turn opens and ends under its turn number, and its prompt settles after it',
    kapPayloads(approvalEvents, 'turn.started')[0]?.turnId === 1
      && approvalEnded?.turnId === 1 && approvalEnded.reason === 'completed'
      && kapPayloads(approvalEvents, 'prompt.completed')[0]?.promptId === 'approval-1'
      && approvalTypes.indexOf('prompt.completed') > approvalTypes.indexOf('turn.ended'),
    JSON.stringify(approvalEnded));
  // Only the state notices for the opening task list and the agent and
  // context frames (section 9h) come ahead of the reset.
  check('the transcript is re-read when KAP replaces it, when the prompt is written, and after every step',
    approvalTypes.filter((type) => !type.startsWith('cosyncing.'))[0] === 'transcript.reset'
      && approvalTypes.includes('transcript.ops')
      && approvalTypes.filter((type) => type === 'turn.step.completed').length === 3,
    approvalTypes.join(','));
  approval.socket.send(JSON.stringify({ type: 'pong', payload: {} }));
  check('a KAP ping reaches the connection, and its pong goes back as KAP\'s',
    approval.received.some((frame) => frame.type === 'ping')
      && JSON.stringify(approval.wire.sent.at(-1)) === JSON.stringify({ type: 'pong' }),
    JSON.stringify(approval.wire.sent.at(-1)));

  const statusAfter = await kapHttp.getJson<Record<string, unknown>>(`/api/v1/sessions/${KAP_LIVE}/status`);
  check('status is answered from the live agent and context frames, in the 0.x field names',
    statusAfter.ok && statusAfter.data.model === 'vllm/qwen3.8-flash-next'
      && statusAfter.data.thinking_level === 'medium' && statusAfter.data.permission === 'manual'
      && typeof statusAfter.data.context_tokens === 'number' && statusAfter.data.max_context_tokens === 262_144
      && statusAfter.data.busy === false,
    JSON.stringify(statusAfter));

  const cancelEvents = kapEvents(kapReplay(hub, KAP.ws.cancel, KAP_LIVE).received);
  const cancelEnded = kapPayloads(cancelEvents, 'turn.ended')[0];
  check('an interrupted KAP turn ends as cancelled, and its prompt is reported aborted',
    cancelEnded?.turnId === 4 && cancelEnded.reason === 'cancelled'
      && kapPayloads(cancelEvents, 'prompt.aborted')[0]?.promptId === 'cancel-1'
      && kapPayloads(cancelEvents, 'prompt.completed').length === 0,
    JSON.stringify(cancelEnded));

  const failedEvents = kapEvents(kapReplay(hub, KAP.ws.failed, KAP_FAILED).received);
  const failedEnded = kapPayloads(failedEvents, 'turn.ended')[0];
  check('a failed KAP turn ends as failed, and the existing failure banner reads the server\'s message',
    failedEnded?.reason === 'failed' && mapKimiTurnFailure(failedEnded) === 'Model not set'
      && kapPayloads(failedEvents, 'prompt.completed')[0]?.promptId === 'fail-nosignin-1'
      && kapPayloads(failedEvents, 'prompt.completed')[0]?.reason === 'failed',
    JSON.stringify(failedEnded));

  const questionEvents = kapEvents(kapReplay(hub, KAP.ws.question, KAP_LIVE).received);
  const liveQuestion = mapKimiQuestionRequest(kapPayloads(questionEvents, 'event.question.requested')[0], false);
  check('a KAP question arrives as the existing question card, then as answered',
    liveQuestion?.message.requestId === KAP_QUESTION_ID
      && liveQuestion.record.items[0]?.options.map((option) => option.label).join(',') === 'Red,Blue'
      && kapPayloads(questionEvents, 'event.question.answered')[0]?.question_id === KAP_QUESTION_ID,
    JSON.stringify(questionEvents.map((frame) => frame.type)));
  const dismissEvents = kapEvents(kapReplay(hub, KAP.ws.questionDismiss, KAP_LIVE).received);
  check('a dismissed KAP question arrives as dismissed',
    kapPayloads(dismissEvents, 'event.question.dismissed')[0]?.question_id === KAP_DISMISSED_ID,
    JSON.stringify(dismissEvents.map((frame) => frame.type)));

  kapReplay(hub, KAP.ws.goal, KAP_LIVE);
  const goal = await kapHttp.getJson<{ objective?: unknown; status?: unknown }>(`/api/v1/sessions/${KAP_LIVE}/goal`);
  check('the goal read answers from the session\'s last goal frame',
    goal.ok && goal.data.objective === 'Keep the kap capture short' && goal.data.status === 'paused',
    JSON.stringify(goal));

  const elsewhere = kapReplay(hub, KAP.ws.approval, KAP_FAILED);
  check('frames about a session the socket did not subscribe are not delivered',
    elsewhere.received.every((frame) => frame.type === 'ack' || frame.type === 'ping'),
    JSON.stringify(elsewhere.received.map((frame) => frame.type)));
  const plain = new KapWire();
  check('a socket to a server the gate did not verify as KAP is passed through untouched',
    hub.socketFactory(() => plain)(`ws://127.0.0.1:${KIMI_DEFAULT_PORT}/api/v1/ws`, undefined) === plain);

  // An oversized latest-turns page. KAP sends the whole page as ONE frame after
  // every subscribe, so on a long, tool-heavy session it outgrows the
  // per-frame ceiling. Built from the captured page, its turn repeated until
  // the frame is past the ceiling; the frame's own head is untouched.
  const bigHub = new KimiKapHub();
  bigHub.noteVerified(kapBaseUrl, 'kap', 'api-generation');
  const approvalRows = KAP.ws.approval ?? [];
  const capturedPage = approvalRows.find((row) => row.dir === 'in' && row.frame?.type === 'turns')?.frame;
  const capturedUserItem = approvalRows.find((row) => row.dir === 'in' && row.frame?.type === 'item.ended')?.frame;
  const rawPageTurns: unknown = capturedPage?.turns;
  const pageTurns: unknown[] = Array.isArray(rawPageTurns) ? rawPageTurns : [];
  if (!capturedPage || !capturedUserItem || pageTurns.length === 0) {
    throw new Error('the 2.7.2 fixture is missing the approval conversation\'s turns page');
  }
  // Each copy adds the page's turns plus a separating comma, but not the page's
  // own two brackets, so a small page needs more copies than ceiling / size.
  const copyBytes = Math.max(1, Buffer.byteLength(JSON.stringify(pageTurns)) - 1);
  const copies = Math.ceil(KIMI_WS_FRAME_MAX_BYTES / copyBytes) + 1;
  const oversizedPage = JSON.stringify({ ...capturedPage, turns: Array.from({ length: copies }, () => pageTurns).flat() });
  check('(setup) the repeated captured page is past the per-frame ceiling',
    Buffer.byteLength(oversizedPage) > KIMI_WS_FRAME_MAX_BYTES);
  const big = kapReplay(bigHub, approvalRows.filter((row) => row.frame?.type === 'response'), KAP_LIVE);
  const afterSubscribe = big.received.length;
  big.wire.fire('message', { data: oversizedPage });
  const fromPage = big.received.slice(afterSubscribe);
  check('an oversized KAP turns page still resets the transcript: one 0.x reset for its session, the page never handed on',
    fromPage.length === 1 && fromPage[0]?.type === 'transcript.reset' && fromPage[0]?.session_id === KAP_LIVE
      && (fromPage[0]?.payload as { agentId?: unknown } | undefined)?.agentId === 'main',
    JSON.stringify(fromPage.map((frame) => frame.type)));
  const afterText = big.received.length;
  big.wire.fire('message', { data: new TextEncoder().encode(oversizedPage).buffer });
  check('...the same page arriving as a binary frame too',
    big.received.length === afterText + 1 && big.received.at(-1)?.type === 'transcript.reset',
    JSON.stringify(big.received.slice(afterText).map((frame) => frame.type)));
  const afterElsewhere = big.received.length;
  big.wire.fire('message', { data: oversizedPage.replace(KAP_LIVE, KAP_FAILED) });
  check('...and an oversized page about a session this socket did not subscribe delivers nothing',
    big.received.length === afterElsewhere);

  // The reset starts the connection's bounded, paged read, which is where the
  // turn in flight is learned. The subscribe landed mid-turn (no
  // `turn.started` on this socket), so only that read can tell the shim which
  // turn its steps, its end and its prompt belong to.
  const bigHttp = new KimiReadOnlyHttp({ baseUrl: kapBaseUrl, token: 'fixture-token' }).speaking(bigHub.translator());
  const reread = await bigHttp.getJson<{ items: unknown[] }>(`/api/v1/sessions/${KAP_LIVE}/messages`, { page_size: 20 });
  const afterReread = big.received.length;
  for (const row of approvalRows) {
    if (row.dir === 'in' && (row.frame?.type === 'turn.updated' || row.frame?.type === 'turn.ended')) big.wire.deliver(row.frame);
  }
  const midTurn = kapEvents(big.received.slice(afterReread));
  check('...after that read, the turn already in flight reports its steps, its end and its prompt\'s settlement live',
    reread.ok
      && kapPayloads(midTurn, 'turn.step.completed').length === 3
      && kapPayloads(midTurn, 'turn.ended')[0]?.turnId === 1
      && kapPayloads(midTurn, 'prompt.completed')[0]?.promptId === 'approval-1',
    JSON.stringify(midTurn.map((frame) => frame.type)));

  const oversizedItem = JSON.stringify({
    ...capturedUserItem,
    item: { ...(capturedUserItem.item as Record<string, unknown>), text: 'x'.repeat(KIMI_WS_FRAME_MAX_BYTES) },
  });
  const afterItem = big.received.length;
  big.wire.fire('message', { data: oversizedItem });
  check('any other oversized KAP frame is handed on untouched, for the connection\'s own ceiling to drop and record',
    big.received.length === afterItem + 1 && big.received.at(-1)?.type === 'item.ended',
    JSON.stringify(big.received.slice(afterItem).map((frame) => frame.type)));

  // ── 9e. The write door on KAP ─────────────────────────────────────────────
  const kapDoor = new KimiDriveHttp({ baseUrl: kapBaseUrl, token: 'fixture-token', wire: 'kap' });
  const lastPost = () => kapPosts().at(-1);
  const createdOutcome = await kapDoor.createSession({ title: 'kap live', metadata: { cwd: '/fixture/workspace' } });
  const createdInfo = mapKimiCreatedSession(createdOutcome.data as KimiV1Session);
  check('the write door\'s create answers the 0.x row the create mapping reads',
    createdInfo?.id === KAP_LIVE && createdInfo.cwd === '/fixture/workspace' && createdInfo.status === 'idle',
    JSON.stringify(createdOutcome.data));

  kapCancel = 'cancel';
  const cancelled = await kapDoor.abortSession(KAP_LIVE);
  check('stop posts KAP\'s `:cancel` with the captured body and reads `{cancelled}` as the 0.x `{aborted}`',
    lastPost()?.path === `/api/v1/sessions/${KAP_LIVE}:cancel`
      && JSON.stringify(lastPost()?.body) === JSON.stringify(kapExchange('cancel').body)
      && cancelled.code === 0 && (cancelled.data as { aborted?: unknown }).aborted === true,
    `${lastPost()?.path} ${JSON.stringify(cancelled.data)}`);
  kapCancel = 'cancelIdle';
  const idleStop = await kapDoor.abortSession(KAP_LIVE);
  check('an idle session\'s `{cancelled:false}` reads as `{aborted:false}`, the already-done notice',
    (idleStop.data as { aborted?: unknown }).aborted === false, JSON.stringify(idleStop.data));
  kapCancel = 'cancel';

  await kapDoor.resolveApproval(KAP_LIVE, KAP_APPROVAL_ID, { decision: 'approved' });
  check('an approval answer posts the captured KAP interaction body to the interaction route',
    lastPost()?.path === `/api/v1/sessions/${KAP_LIVE}/interactions/${KAP_APPROVAL_ID}`
      && JSON.stringify(lastPost()?.body) === JSON.stringify(kapExchange('approvalApprove').body),
    JSON.stringify(lastPost()));
  await kapDoor.resolveApproval(KAP_LIVE, KAP_APPROVAL_ID, { decision: 'approved', scope: 'session' });
  check('a session-scoped approval keeps its scope on KAP',
    JSON.stringify(lastPost()?.body) === JSON.stringify({ kind: 'approval', decision: 'approved', scope: 'session' }),
    JSON.stringify(lastPost()?.body));
  await kapDoor.answerQuestion(KAP_LIVE, KAP_QUESTION_ID, { answers: { q_0: { kind: 'single', option_id: 'opt_0_0' } } });
  check('a question answer posts the captured KAP interaction body',
    lastPost()?.path === `/api/v1/sessions/${KAP_LIVE}/interactions/${KAP_QUESTION_ID}`
      && JSON.stringify(lastPost()?.body) === JSON.stringify(kapExchange('questionAnswer').body),
    JSON.stringify(lastPost()?.body));
  const dismissed = await kapDoor.dismissQuestion(KAP_LIVE, KAP_DISMISSED_ID);
  check('a dismissal posts the captured KAP interaction body and succeeds',
    lastPost()?.path === `/api/v1/sessions/${KAP_LIVE}/interactions/${KAP_DISMISSED_ID}`
      && JSON.stringify(lastPost()?.body) === JSON.stringify(kapExchange('questionDismiss').body)
      && dismissed.code === 0,
    JSON.stringify(lastPost()?.body));
  const lockedPrompt = await kapDoor.submitPrompt(KAP_LOCKED, { content: [{ type: 'text', text: 'hello from the server' }] })
    .then(() => undefined, (error: unknown) => error);
  check('a prompt to a session another Kimi process holds throws the 40931 lock code drive demotes on',
    isKimiWriteError(lockedPrompt) && lockedPrompt.code === KIMI_SESSION_LOCKED_CODE
      && /in use by another Kimi Code/.test(lockedPrompt.message),
    String(lockedPrompt));
  for (const on of [true, false]) {
    const captured = kapModesExchange(on ? 'profilePlanOn' : 'profilePlanOff');
    const switched = await kapDoor.setPlanMode(KAP_LIVE, { agent_config: { plan_mode: on } });
    check(`plan mode ${on ? 'on' : 'off'} posts the captured body to the profile route, and 2.9.1 answers with the agent in that mode`,
      lastPost()?.path === `/api/v1/sessions/${KAP_LIVE}/profile`
        && JSON.stringify(lastPost()?.body) === JSON.stringify(captured.body)
        && switched.code === 0
        && (switched.data as { agent?: { plan_mode?: unknown } }).agent?.plan_mode === on,
      `${lastPost()?.path} ${JSON.stringify(lastPost()?.body)} ${JSON.stringify(switched.data)}`);
  }
  // NEGATIVE CONTROL: the 0.x door is unchanged, and 2.7.2 refuses its stop.
  const legacyStop = await new KimiDriveHttp({ baseUrl: kapBaseUrl, token: 'fixture-token' }).abortSession(KAP_LIVE)
    .then(() => undefined, (error: unknown) => error);
  check('the 0.x door still posts `:abort`, which 2.7.2 refuses as an unsupported action (captured)',
    lastPost()?.path === `/api/v1/sessions/${KAP_LIVE}:abort` && isKimiWriteError(legacyStop) && legacyStop.code === 40001,
    String(legacyStop));

  // ── 9f. Kimi Desktop beside `kimi web`: only the CLI server is addressed ───
  //
  // Desktop registers its own server in the same registry under another
  // `product`; this adapter addresses the CLI's alone, so one Desktop beside
  // one `kimi web` is still exactly one server rather than an ambiguous two.
  // (The other product value below is the test's, not a captured one.)
  {
    const records: Record<string, unknown> = {
      'cli.json': KAP.instanceRecord,
      'other.json': { ...KAP.instanceRecord, server_id: 'another-product-server', port: KIMI_DEFAULT_PORT + 7, product: 'another-product' },
      'empty.json': { ...KAP.instanceRecord, server_id: 'empty-product-server', product: '' },
    };
    const scanned = scanKimiInstances('/h', {
      listFiles: () => ({ names: Object.keys(records), truncated: false }),
      readJson: (path) => records[path.slice(path.lastIndexOf('/') + 1)],
      pidAlive: () => true,
    });
    check('a server registered by another Kimi product is ignored, and the CLI server stays the one server',
      scanned.live.length === 1 && scanned.live[0]?.serverId === KAP_RECORD.serverId
        && scanned.live[0]?.product === 'kimi-code-cli'
        && scanned.otherProducts === 1 && scanned.invalid === 1,
      JSON.stringify(scanned));
  }

  // ── 9g. A refused launch is not offered again until the binary changes ────
  //
  // With no host running the broker starts `kimi web` from the installed
  // binary; when that binary is a version the gate refuses, every start
  // produced a refused host and the next pass started it again. The adapter
  // now attributes the refusal to its own offer and withholds the launch while
  // the binary is unchanged.
  {
    let now = 1_795_507_000_000;
    let identity = 'binary-a';
    let live: KimiInstanceScan['live'] = [];
    const unsupportedHost = (startedAt: number) => ({
      baseUrl: `http://127.0.0.1:${KIMI_DEFAULT_PORT}`, port: KIMI_DEFAULT_PORT, pid: 4242,
      serverId: 'refused-host', hostVersion: '2.6.3', startedAt,
    });
    const supervised = new KimiAdapter({
      env: {}, homeDir: '/fixture/home',
      instanceScan: () => ({ live, stale: 0, invalid: 0, truncated: false }),
      readToken: () => 'fixture-token',
      resolveExecutable: (command: string) => (command === 'kimi' ? '/fixture/bin/kimi' : undefined),
      executableIdentity: () => identity,
      now: () => now,
    });
    const offered = await supervised.describeManagedHost();
    check('with no host running, a launch is offered',
      !!offered?.launch && offered.locator.kind === 'absent', JSON.stringify(offered?.launch));
    // The broker describes the host again while that start is under way (a
    // readiness poll) before the record appears. Kimi stamps `started_at`
    // before it writes the record, so this poll lands AFTER the start the
    // record will report — and must not move the offer past it.
    const startedAt = now + 1_500;
    now += 1_800;
    const polled = await supervised.describeManagedHost();
    check('a readiness poll before the record appears still offers the same launch',
      !!polled?.launch && polled.locator.kind === 'absent', JSON.stringify(polled?.launch));
    live = [unsupportedHost(startedAt)];
    now += 3_200;
    check('the host that launch produced is refused for its version', !(await supervised.isAvailable()));
    live = [];
    const withheld = await supervised.describeManagedHost();
    check('the same binary is not offered again once a launch of it was refused',
      withheld !== null && withheld.launch === null && withheld.locator.kind === 'absent',
      JSON.stringify(withheld?.launch));
    check('...on every later pass', (await supervised.describeManagedHost())?.launch === null);
    identity = 'binary-b';
    check('replacing the binary (an upgrade, a reinstall) lifts the hold',
      !!(await supervised.describeManagedHost())?.launch);

    let userLive: KimiInstanceScan['live'] = [unsupportedHost(now - 60_000)];
    const userStarted = new KimiAdapter({
      env: {}, homeDir: '/fixture/home',
      instanceScan: () => ({ live: userLive, stale: 0, invalid: 0, truncated: false }),
      readToken: () => 'fixture-token',
      resolveExecutable: (command: string) => (command === 'kimi' ? '/fixture/bin/kimi' : undefined),
      executableIdentity: () => 'binary-a',
      now: () => now,
    });
    await userStarted.describeManagedHost();
    check('an unsupported host the user started is refused too', !(await userStarted.isAvailable()));
    userLive = [];
    check('...but suppresses nothing: no launch of this adapter produced it',
      !!(await userStarted.describeManagedHost())?.launch);
  }

  // ── 9h. Refused turns, background tasks, plan reviews and steering ────────
  //
  // Against the second 2.7.2 capture, every conversation its own session,
  // served or replayed as captured. The scripted local model behind it only
  // chose which tool to call; every frame and answer is the server's own.
  {
    type Activity = Extract<AgentMessage, { type: 'agent-activity' }>;
    type ToolResult = Extract<AgentMessage, { type: 'tool-result' }>;
    type Overlay = Extract<AgentMessage, { type: 'metadata-update' }>;
    const settle = async (done: () => boolean): Promise<boolean> => {
      for (let round = 0; round < 400 && !done(); round += 1) await Bun.sleep(5);
      return done();
    };
    /** A fresh adapter, so each attach below starts with no live state, with a hand on its poll timer. */
    const taskAdapter = () => {
      const wires: KapWire[] = [];
      const ticks: Array<() => void> = [];
      const adapter = new KimiAdapter({
        env: {},
        homeDir: '/fixture/home',
        instanceScan: () => kapScan,
        readToken: () => 'fixture-token',
        observe: {
          socketFactory: () => {
            const wire = new KapWire();
            wires.push(wire);
            return wire;
          },
          setInterval: (handler: () => void) => {
            ticks.push(handler);
            return ticks.length;
          },
          clearInterval: () => {},
        },
      });
      return { adapter, wires, ticks };
    };
    /** Open a connection's socket (unless it is open already) and play captured server frames into it. */
    const play = (wire: KapWire | undefined, frames: KapFrameRow[], open = true): void => {
      if (!wire) throw new Error('the connection opened no socket');
      if (open) wire.fire('open', {});
      const requestId = wire.sent.find((frame) => frame.type === 'subscribe')?.request_id;
      for (const row of frames) {
        if (row.dir !== 'in' || !row.frame) continue;
        wire.deliver(row.frame.type === 'response' ? { ...row.frame, request_id: requestId } : row.frame);
      }
    };
    /** A session's history through the read door, folded by the mapper with one walk's state. */
    const historyRows = async (sessionId: string): Promise<KimiMappedRow[]> => {
      const page = await kapHttp.getJson<KimiMessagePage>(`/api/v1/sessions/${sessionId}/messages`, { page_size: 100 });
      if (!page.ok) throw new Error(`the read door refused ${sessionId}: ${page.reason}`);
      return mapKimiMessagePage(page.data, createKimiMappingState()).rows;
    };
    const activities = (messages: readonly AgentMessage[], key: string): Activity[] =>
      messages.filter((message): message is Activity => message.type === 'agent-activity' && message.key === key);
    const resultsOf = (messages: readonly AgentMessage[], callId: string): ToolResult[] =>
      messages.filter((message): message is ToolResult => message.type === 'tool-result' && message.callId === callId);
    const errorText = (message: AgentMessage | undefined): unknown =>
      message?.type === 'error' ? message.message : undefined;
    /** A captured conversation through the socket shim, its task states, and the rows they map to. */
    const taskReplay = (frames: KapFrameRow[], sessionId: string) => {
      const events = kapEvents(kapReplay(hub, frames, sessionId).received);
      const payloads = kapPayloads(events, KIMI_BACKGROUND_TASKS_EVENT);
      const tasks = payloads.flatMap((payload) => (Array.isArray(payload.tasks) ? payload.tasks as unknown[] : []));
      const rows = tasks.flatMap((task) => {
        const row = mapKimiBackgroundTask(task);
        return row ? [row] : [];
      });
      return { events, payloads, tasks, rows };
    };

    // A turn the provider refused. The reason is on the turn itself, so it is
    // read from the server rather than from the journal's tail.
    const REFUSAL = 'fixture quota refusal: you\'ve reached your usage limit, see https://example.invalid/billing';
    const refusedRows = await historyRows(KAP_REFUSED);
    const refusedErrors = refusedRows.filter((row) => row.message.type === 'error');
    check('a refused KAP turn reads back with its reason from the server\'s turn read, last in that turn and keyed by it',
      refusedErrors.length === 1
        && refusedErrors[0]?.identity === 'error:kimi-turn-failed:0'
        && errorText(refusedErrors[0]?.message) === REFUSAL
        && refusedRows.at(-1) === refusedErrors[0],
      JSON.stringify(refusedRows.map((row) => row.identity)));
    const unconfigured = (await historyRows(KAP_FAILED)).filter((row) => row.message.type === 'error');
    check('...and so does the first capture\'s turn that had no model set',
      unconfigured.length === 1 && errorText(unconfigured[0]?.message) === 'Model not set',
      JSON.stringify(unconfigured));
    const refusedReplay = kapEvents(kapReplay(hub, kapTaskFrames('fail'), KAP_REFUSED).received);
    check('each `agent` and `context` frame of the main agent is passed on as a state change',
      kapPayloads(refusedReplay, KIMI_AGENT_STATE_EVENT).length === 5,
      JSON.stringify(refusedReplay.map((frame) => frame.type)));

    {
      const { adapter, wires } = taskAdapter();
      const refused = await adapter.attach(KAP_REFUSED);
      const seen: AgentMessage[] = [];
      refused.subscribe((message) => seen.push(message));
      const history = await refused.getHistory();
      const shown = history.filter((message) => message.type === 'error');
      check('an attach shows a refused turn\'s reason once, in the history it reads',
        shown.length === 1 && errorText(shown[0]) === REFUSAL, JSON.stringify(shown));
      const readings = () => seen.filter((message): message is Overlay =>
        message.type === 'metadata-update' && message.key === 'contextUsage');
      const latest = () => readings().at(-1)?.value as { used?: unknown; max?: unknown } | undefined;
      check('(setup) no context reading is known before the session\'s socket has spoken', readings().length === 0);
      const requestsBefore = kapRequests.length;
      play(wires.at(-1), kapTaskFrames('fail'));
      await settle(() => latest()?.used === 81);
      check('the chips follow the `agent` and `context` frames: the latest reading arrives with no poll and no status request',
        latest()?.used === 81 && latest()?.max === 262_144
          && !kapRequests.slice(requestsBefore).some((entry) => entry.path.endsWith('/status')),
        JSON.stringify(readings()));
      await Bun.sleep(50);
      check('...and the live `turn.ended` for the refused turn adds no second row',
        !seen.some((message) => message.type === 'error'),
        JSON.stringify(seen.filter((message) => message.type === 'error')));
      await refused.close();
    }
    {
      const { adapter, wires } = taskAdapter();
      kapRefusedBeforeTurn = true;
      const refused = await adapter.attach(KAP_REFUSED);
      const seen: AgentMessage[] = [];
      refused.subscribe((message) => seen.push(message));
      const history = await refused.getHistory();
      check('(setup) before its turn ran, the refused session has no failure to show',
        !history.some((message) => message.type === 'error'));
      play(wires.at(-1), kapTaskFrames('fail'));
      // The turn has run, so the server's read now carries it, failure and all.
      kapRefusedBeforeTurn = false;
      const afterTurn = kapRequests.length;
      await settle(() => kapRequests.slice(afterTurn).some((entry) =>
        entry.path === `/api/v1/sessions/${KAP_REFUSED}/agents/main/turns`));
      await Bun.sleep(50);
      const errors = seen.filter((message) => message.type === 'error');
      check('a failure seen live and then read from the server is one row',
        errors.length === 1 && errorText(errors[0]) === REFUSAL, JSON.stringify(errors));
      await refused.close();
    }

    // Background shell tasks and subagents, read back from history: the
    // settlement notification folds into the call that started the task.
    const bgshellHistory = (await historyRows(KAP_BGSHELL)).map((row) => row.message);
    const bgResults = resultsOf(bgshellHistory, 'call_fixture_Bash_bae8b5');
    check('a background command\'s settlement folds into its call as the deferred result, naming where its output was saved',
      bgResults.length === 2
        && String(bgResults[0]?.result).startsWith('task_id: bash-84nnpsi8\n')
        && String(bgResults[1]?.result).startsWith('Background process completed\nWall time: 6.010 seconds\n')
        && String(bgResults[1]?.result).includes('\nFull output: /fixture/kimi-code-home/sessions/')
        && bgResults[1]?.isError !== true
        && !bgshellHistory.some((message) => message.type === 'notice'
          || (message.type === 'user-message' && message.text.includes('<notification'))),
      JSON.stringify(bgResults.map((message) => message.result)));
    const bgfailResults = resultsOf((await historyRows(KAP_BGFAIL)).map((row) => row.message), 'call_fixture_Bash_6d3afe');
    check('...and a failed one as a failed result',
      bgfailResults.length === 2 && bgfailResults[1]?.isError === true
        && String(bgfailResults[1]?.result).startsWith('Background process failed\n'),
      JSON.stringify(bgfailResults.map((message) => [message.isError, message.result])));
    const agentbgHistory = (await historyRows(KAP_AGENTBG)).map((row) => row.message);
    const detachedBar = activities(agentbgHistory, 'agent:call_fixture_Agent_1a6ac8');
    check('a detached subagent\'s bar opens at its spawn result and closes at its settlement notification',
      detachedBar.map((message) => message.status).join(',') === 'running,done'
        && detachedBar.every((message) => message.title === 'fixture background child')
        && String(resultsOf(agentbgHistory, 'call_fixture_Agent_1a6ac8').at(-1)?.result).startsWith('Background agent completed\n'),
      JSON.stringify(detachedBar));
    const foregroundBar = activities((await historyRows(KAP_AGENTFG)).map((row) => row.message), 'agent:call_fixture_Agent_2dacb2');
    check('a foreground subagent\'s bar opens at its call and closes at its result',
      foregroundBar.map((message) => message.status).join(',') === 'running,done'
        && foregroundBar[0]?.title === 'fixture child task',
      JSON.stringify(foregroundBar));

    // The same tasks live, from the task frames.
    const bgshell = taskReplay(kapTaskFrames('bgshell'), KAP_BGSHELL);
    check('task frames reach the connection as task states: the subscribe\'s whole list first, then each change',
      bgshell.payloads.length === 5 && bgshell.tasks.length === 4
        && bgshell.payloads[0]?.snapshot === true
        && bgshell.payloads.slice(1).every((payload) => payload.snapshot === false)
        && bgshell.payloads.every((payload) => payload.agentId === 'main'),
      JSON.stringify(bgshell.payloads.map((payload) => [payload.snapshot, payload.tasks])));
    const bgKey = 'cmd:call_fixture_Bash_bae8b5';
    const bgEnd = bgshell.rows.at(-1)?.message;
    check('a background command is one row under its call: running from its start, then done with its start and run time',
      bgshell.rows.length === 4
        && bgshell.rows.every((row) => row.key === bgKey && row.message.key === bgKey && row.message.kind === 'command')
        && bgshell.rows.slice(0, 3).every((row) => row.running && row.message.status === 'running'
          && row.message.startedAtMs === Date.parse('2026-11-28T03:37:06.137Z') && row.message.elapsedMs === undefined)
        && bgEnd?.status === 'done' && bgEnd.elapsedMs === 6010 && bgEnd.startedAtMs === Date.parse('2026-11-28T03:37:06.137Z'),
      JSON.stringify(bgshell.rows.map((row) => row.message)));
    check('...titled by its description, with the command beneath it',
      bgEnd?.title === 'fixture background sleep' && bgEnd.subtitle === 'sleep 6; echo bg-shell-done',
      JSON.stringify(bgEnd));
    const bgfailEnd = taskReplay(kapTaskFrames('bgfail'), KAP_BGFAIL).rows.at(-1)?.message;
    check('a background command that failed ends as an error, with no exit code invented',
      bgfailEnd?.key === 'cmd:call_fixture_Bash_6d3afe' && bgfailEnd.status === 'error'
        && bgfailEnd.elapsedMs === 2009 && bgfailEnd.exitCode === undefined,
      JSON.stringify(bgfailEnd));
    const swarm = taskReplay(kapTaskFrames('swarm'), KAP_SWARM);
    check('swarm members are a row each under their shared call, running then done',
      JSON.stringify(swarm.rows.map((row) => `${row.key}:${row.message.status}`)) === JSON.stringify([
        'agent:call_fixture_AgentSwarm_11e311#1:running', 'agent:call_fixture_AgentSwarm_11e311#2:running',
        'agent:call_fixture_AgentSwarm_11e311#1:done', 'agent:call_fixture_AgentSwarm_11e311#2:done',
      ])
        && swarm.rows.every((row) => row.message.kind === 'subagent' && row.message.agentsTotal === 1)
        && swarm.rows[0]?.message.title === 'fixture swarm #1 (coder)',
      JSON.stringify(swarm.rows.map((row) => row.message)));
    const promote = taskReplay(kapTaskFrames('promote'), KAP_PROMOTE);
    const unshown = [
      taskReplay(kapTaskFrames('agentfg'), KAP_AGENTFG),
      taskReplay(kapTaskFrames('agentbg'), KAP_AGENTBG),
      promote,
      taskReplay(KAP.ws.question ?? [], KAP_LIVE),
    ];
    check('a foreground command, a lone subagent and a question\'s task add no row: each has its card or bar already',
      unshown.every((replay) => replay.tasks.length > 0 && replay.rows.length === 0),
      JSON.stringify(unshown.map((replay) => [replay.tasks.length, replay.rows.length])));
    const endedTask = bgshell.tasks.at(-1) as Record<string, unknown> | undefined;
    const endedAs = (outcome: string) => mapKimiBackgroundTask({ ...endedTask, outcome })?.message.status;
    check('an ending the server cannot vouch for withdraws the row instead of giving it an outcome (the captured ending, its outcome varied)',
      endedAs('timed_out') === 'error' && endedAs('killed') === 'error'
        && endedAs('lost') === 'retired' && endedAs('an-ending-not-yet-known') === 'retired',
      ['timed_out', 'killed', 'lost', 'an-ending-not-yet-known'].map(endedAs).join(','));

    {
      // One connection watches a background command through to its end...
      const { adapter, wires } = taskAdapter();
      const watched = await adapter.attach(KAP_BGSHELL);
      const seen: AgentMessage[] = [];
      watched.subscribe((message) => seen.push(message));
      await watched.getHistory();
      play(wires.at(-1), kapTaskFrames('bgshell'));
      const statuses = () => activities(seen, bgKey).map((message) => message.status).join(',');
      check('an attached connection shows the background command as one row, running and then done, each once',
        statuses() === 'running,done', statuses());
      wires.at(-1)?.close();
      check('...and losing the stream after it ended takes nothing down', statuses() === 'running,done', statuses());
      await watched.close();
    }
    {
      // ...another loses the stream while it runs.
      const { adapter, wires, ticks } = taskAdapter();
      const watched = await adapter.attach(KAP_BGSHELL);
      const seen: AgentMessage[] = [];
      watched.subscribe((message) => seen.push(message));
      await watched.getHistory();
      const frames = kapTaskFrames('bgshell');
      const firstTask = frames.findIndex((row) => row.frame?.type === 'task');
      play(wires.at(-1), frames.slice(0, firstTask + 1));
      const statuses = () => activities(seen, bgKey).map((message) => message.status).join(',');
      check('(setup) the background command is running', statuses() === 'running', statuses());
      const socketsBefore = wires.length;
      wires.at(-1)?.close();
      check('a running background row is withdrawn with the stream that vouched for it',
        statuses() === 'running,retired', statuses());
      // The resync re-resolves the server and reopens the stream; the poll tick would too.
      ticks.at(-1)?.();
      await settle(() => wires.length > socketsBefore);
      play(wires.at(-1), kapTaskFrames('bgshellResubscribe'));
      check('...and put back by the whole list the resubscribe answers with, while the task still runs (captured)',
        statuses() === 'running,retired,running', statuses());
      // The list this session's first subscribe answered (no tasks), standing
      // in for a resubscribe after the task ended unseen.
      wires.at(-1)?.deliver(frames.find((row) => row.frame?.type === 'task.list')?.frame);
      check('a whole list that no longer names a running row withdraws it',
        statuses() === 'running,retired,running,retired', statuses());
      await watched.close();
    }

    // Plan reviews: an ordinary approval whose display is the plan.
    const PLAN = '# Fixture plan\n\n1. Read the README.\n2. Write a summary.\n\nTwo approaches are possible: A (short) or B (long).';
    const planPending = await kapHttp.getJson<{ items: unknown[] }>(`/api/v1/sessions/${KAP_PLAN}/approvals`, { status: 'pending' });
    const planCard = planPending.ok ? mapKimiApprovalRequest(planPending.data.items[0], false) : undefined;
    check('a plan review is an approval card showing the plan as written, then the approaches the agent offered',
      planCard?.requestId === 'approval_d2445e03-faf4-47da-821d-be5294a250cb'
        && planCard.toolName === 'ExitPlanMode'
        && planCard.title === 'ExitPlanMode — Presenting plan and exiting plan mode'
        && planCard.detail === `${PLAN}\n\nApproaches offered:\n- Approach A: The short way.\n- Approach B: The long way.\n`
          + 'Approving does not choose one; name the approach in your next message.',
      JSON.stringify(planCard));
    check('...answered by approve or reject only: a plan is never approved for the whole session',
      JSON.stringify(planCard?.options) === JSON.stringify(['approve', 'reject']), JSON.stringify(planCard?.options));
    const onePending = await kapHttp.getJson<{ items: unknown[] }>(`/api/v1/sessions/${KAP_PLAN_ONE}/approvals`, { status: 'pending' });
    const oneCard = onePending.ok ? mapKimiApprovalRequest(onePending.data.items[0], false) : undefined;
    const oneNotice = onePending.ok ? mapKimiApprovalRequest(onePending.data.items[0], true) : undefined;
    check('a plan offered without alternatives shows the plan alone',
      oneCard?.detail === PLAN && JSON.stringify(oneCard.options) === JSON.stringify(['approve', 'reject']),
      JSON.stringify(oneCard));
    check('...and an observer sees it on a read-only card with no answers',
      oneNotice?.readOnly === true && oneNotice.options === undefined && oneNotice.detail === PLAN,
      JSON.stringify(oneNotice));
    const planEvents = kapEvents(kapReplay(hub, kapTaskFrames('plan'), KAP_PLAN).received);
    const livePlan = mapKimiApprovalRequest(kapPayloads(planEvents, 'event.approval.requested')[0], false);
    check('the live plan review arrives as the same card, then resolves as approved',
      livePlan?.detail === planCard?.detail
        && kapPayloads(planEvents, 'event.approval.resolved')[0]?.decision === 'approved',
      JSON.stringify(planEvents.map((frame) => frame.type)));
    // Plan mode as the server reports it, on the `agent` frame: the mode
    // picker reads a session in plan mode as `plan`, and the approval mode
    // again once the approved plan has ended plan mode (captured: the frames
    // go false, true while the plan is written and reviewed, then false).
    const planFrames = kapTaskFrames('plan');
    const enteredAt = planFrames.findIndex((row) => row.frame?.type === 'agent' && row.frame.plan_mode === true);
    const pickerModeAfter = async (frames: KapFrameRow[]): Promise<unknown> => {
      kapReplay(hub, frames, KAP_PLAN);
      const status = await kapHttp.getJson<unknown>(`/api/v1/sessions/${KAP_PLAN}/status`);
      const info = status.ok
        ? mapKimiSessionStatus(status.data).find((message) => message.type === 'metadata-update' && message.key === 'sessionInfo')
        : undefined;
      return (info as { value?: { currentMode?: unknown } } | undefined)?.value?.currentMode;
    };
    const whilePlanning = await pickerModeAfter(planFrames.slice(0, enteredAt + 1));
    const afterApproval = await pickerModeAfter(planFrames);
    check('a KAP session in plan mode reads as `plan` on the mode picker, and as its approval mode once the approved plan ends it',
      enteredAt > 0 && whilePlanning === 'plan' && afterApproval === 'manual',
      `entered@${enteredAt} while=${String(whilePlanning)} after=${String(afterApproval)}`);
    const rejectEvents = kapEvents(kapReplay(hub, kapTaskFrames('planReject'), KAP_PLAN_REJECT).received);
    check('...and a rejected one resolves as rejected',
      kapPayloads(rejectEvents, 'event.approval.resolved')[0]?.decision === 'rejected',
      JSON.stringify(kapPayloads(rejectEvents, 'event.approval.resolved')));
    const approvedPlan = kapTaskExchange('planOneOptionRespond');
    await kapDoor.resolveApproval(KAP_PLAN_ONE, approvedPlan.path.split('/').at(-1) ?? '', { decision: 'approved' });
    check('approving a plan posts the captured plan approval',
      lastPost()?.path === approvedPlan.path && JSON.stringify(lastPost()?.body) === JSON.stringify(approvedPlan.body),
      JSON.stringify(lastPost()));
    const rejectedPlan = kapTaskExchange('planRejectRespond');
    await kapDoor.resolveApproval(KAP_PLAN_REJECT, rejectedPlan.path.split('/').at(-1) ?? '', { decision: 'rejected' });
    check('...and rejecting one the captured rejection',
      lastPost()?.path === rejectedPlan.path && JSON.stringify(lastPost()?.body) === JSON.stringify(rejectedPlan.body),
      JSON.stringify(lastPost()));

    // A prompt sent while a turn runs steers it: queued by the server, then
    // promoted into the running turn.
    const steerBody: KimiPromptSubmissionBody = { content: [{ type: 'text', text: 'also mention this' }] };
    const postsSince = (start: number) => kapPosts().slice(start);
    kapPromptAnswer = 'promoteQueue';
    kapSteerAnswer = 'promoteSteer';
    let postsBefore = kapPosts().length;
    const steered = await kapDoor.submitPrompt(KAP_PROMOTE, steerBody, { steer: true });
    check('a prompt the server queued behind a running turn is promoted into it with the captured promotion body',
      postsSince(postsBefore).map((entry) => entry.path).join(',')
        === `/api/v1/sessions/${KAP_PROMOTE}/prompts,/api/v1/sessions/${KAP_PROMOTE}/prompts:steer`
        && JSON.stringify(postsSince(postsBefore)[1]?.body) === JSON.stringify(kapTaskExchange('promoteSteer').body)
        && (steered.data as { status?: unknown } | undefined)?.status === 'queued',
      JSON.stringify(postsSince(postsBefore)));
    postsBefore = kapPosts().length;
    await kapDoor.submitPrompt(KAP_PROMOTE, steerBody);
    check('...only when asked: a prompt sent without steering stays queued',
      postsSince(postsBefore).length === 1, JSON.stringify(postsSince(postsBefore)));
    kapSteerAnswer = 'promoteSteerAgain';
    postsBefore = kapPosts().length;
    const late = await kapDoor.submitPrompt(KAP_PROMOTE, steerBody, { steer: true }).then(() => undefined, (error: unknown) => error);
    check('a promotion the turn already took (40402, captured) does not fail the prompt',
      postsSince(postsBefore).length === 2 && late === undefined, String(late));
    kapSteerAnswer = 'promoteSteer';
    kapPromptAnswer = 'promoteSubmit';
    postsBefore = kapPosts().length;
    await kapDoor.submitPrompt(KAP_PROMOTE, steerBody, { steer: true });
    check('a prompt that opened a turn of its own is not promoted',
      postsSince(postsBefore).length === 1, JSON.stringify(postsSince(postsBefore)));
    kapPromptAnswer = 'promoteQueue';
    postsBefore = kapPosts().length;
    await new KimiDriveHttp({ baseUrl: kapBaseUrl, token: 'fixture-token' })
      .submitPrompt(KAP_PROMOTE, steerBody, { steer: true });
    check('the 0.x door never promotes: that wire has no promotion route',
      postsSince(postsBefore).length === 1, JSON.stringify(postsSince(postsBefore)));
    check('on the steered session each prompt settles with the turn that ran it, the promoted one opening the next',
      JSON.stringify(kapPayloads(promote.events, 'turn.started').map((payload) => payload.turnId)) === JSON.stringify([0, 1])
        && JSON.stringify(kapPayloads(promote.events, 'prompt.completed').map((payload) => payload.promptId))
          === JSON.stringify(['promote-1', 'promote-queued-1']),
      JSON.stringify(promote.events.map((frame) => frame.type)));
  }
} catch (error) {
  check('KAP harness completed', false, error instanceof Error ? `${error.message}\n${error.stack}` : String(error));
} finally {
  kapServer.stop(true);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
