#!/usr/bin/env bun
/**
 * Deterministic functional acceptance for the OpenCode terminal-attach shim's RUNTIME REDIRECT logic
 * (packages/typescript/adapters/opencode/assets/opencode-shim.sh).
 *
 * This is the OpenCode analog of proving the terminal-join path: a bare `opencode` (or `opencode <dir>`)
 * must become a client of the shared, broker-managed serve so its live session shows up — and syncs — in
 * the app. Codex/Pi terminals auto-join their shared daemon/bridge natively; OpenCode has no such native
 * hook, so this shell shim is the ONLY bridge, and this test guards its decisions:
 *   - serve reachable + 0 args        -> `opencode attach http://127.0.0.1:<port> --dir "$PWD"`
 *   - serve reachable + 1 dir arg     -> `opencode attach http://127.0.0.1:<port> --dir <dir>`
 *   - any flag / subcommand (incl. `serve`, `attach`, `run`) / >=2 args / a non-dir single arg -> pass through
 *   - serve UNREACHABLE               -> warn on stderr + start a private instance, NEVER attach
 *   - honors the COSYNCING_OPENCODE_PORT override
 *
 * The shim claims bash AND zsh support, so the whole matrix runs under both (zsh skipped when absent). The
 * fake `opencode` echoes its argv one-per-line (NOT $*) so argument boundaries are provable — e.g. that
 * `run "hello world"` reaches the binary as two arguments, not three. Complements the install<->uninstall
 * coverage in test-opencode-shim-symmetry.ts. Hermetic: a fake `opencode` on PATH + an in-process serve.
 *
 *   bun run packages/typescript/broker/test/broker/test-opencode-shim-runtime.ts
 */
export {};
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SHIM = join(import.meta.dir, '../../../adapters/opencode/assets/opencode-shim.sh');
const REBUILD_RESTART = join(import.meta.dir, '../../../../../scripts/dev/rebuild-restart-app.sh');
const UI_DRIVE = join(import.meta.dir, '../../../../../scripts/dev/ui-drive.mjs');
const REPO_ROOT = join(import.meta.dir, '../../../../..');

interface Assertion { name: string; ok: boolean; detail?: string }
const assertions: Assertion[] = [];
function check(name: string, ok: boolean, detail = ''): void {
  assertions.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

// The review restart owns the same managed OpenCode server the shim attaches terminals to. Its
// pre-SIGTERM guard is part of this gated runtime claim: otherwise a normal app rebuild can leave
// the terminal alive while silently destroying its in-flight model turn.
{
  const script = readFileSync(REBUILD_RESTART, 'utf8');
  const stopStart = script.indexOf('stop_review_broker()');
  const stopEnd = script.indexOf('\nstart_review_broker()', stopStart);
  const stopBody = script.slice(stopStart, stopEnd);
  check(
    'review restart queries a fresh roster for active OpenCode turns',
    script.includes('/api/sessions?window=all&refresh=1')
      && script.includes('.tool == "opencode"')
      && script.includes('.status == "working" or .status == "needs-input"'),
  );
  check(
    'review restart fails closed before SIGTERM when OpenCode activity cannot be ruled out',
    script.includes('could not verify whether the broker owns an active OpenCode turn; refusing restart')
      && stopBody.indexOf('assert_no_active_opencode_turns') >= 0
      && stopBody.indexOf('assert_no_active_opencode_turns') < stopBody.indexOf('kill -TERM'),
  );
  check(
    'review broker defaults cannot collide with a packaged install state, cache, or port',
    script.includes('COSYNCING_REVIEW_PORT:-17734')
      && script.includes('COSYNCING_REVIEW_STATE_HOME:-${REPO_ROOT}/output/review/state')
      && script.includes('COSYNCING_REVIEW_CACHE_DIR:-${REPO_ROOT}/output/review/cache')
      && !script.includes('COSYNCING_REVIEW_STATE_HOME:-${HOME}/.cosyncing'),
  );
  check(
    'UI driving defaults to the source review broker',
    readFileSync(UI_DRIVE, 'utf8').includes('arg("base", "http://127.0.0.1:17734/cosy/")'),
  );
}

// Execute the real launcher against a live listener on the installed port. The guard must fire before the
// launcher builds artifacts, stops a review broker, or creates review state: source and package brokers do
// not have independent ownership of their managed Codex daemon and OpenCode server yet.
//
// The precondition is "something is listening on 7734", and the installed broker running normally is the
// commonest way for that to be true. So the fixture listener is only raised when the port is FREE: binding
// it unconditionally made a required gate fail on every host where the product was actually running, which
// is precisely the state this claim is about. When the port is already taken the existing listener supplies
// the precondition as-is — nothing here probes it, stops it, or touches its state either way.
{
  const collisionTmp = mkdtempSync(join(tmpdir(), 'cosyncing-review-collision-'));
  const reviewState = join(collisionTmp, 'state');
  const reviewCache = join(collisionTmp, 'cache');
  // Bind-or-yield rather than check-then-bind: a probe followed by a bind can lose the port in between,
  // and the failure mode of that race is a fixture that never came up on a port the test believes is busy.
  //
  // ONLY `EADDRINUSE` means "something else already holds the port". Any other bind failure — a
  // descriptor limit, a permission or resource error — says nothing about the port, and swallowing it
  // would run the launcher under a precondition that was never established, against a port that may
  // well be free. That fails open on the one thing this claim is about, so it rethrows.
  let installedListener: ReturnType<typeof Bun.serve> | undefined;
  try {
    installedListener = Bun.serve({
      port: 7734,
      hostname: '127.0.0.1',
      fetch: () => new Response('installed fixture'),
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EADDRINUSE') throw error;
    installedListener = undefined;
  }
  const precondition = installedListener ? 'fixture listener' : 'listener already present';
  try {
    const proc = Bun.spawn(['bash', REBUILD_RESTART, '--restart-only'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        COSYNCING_REVIEW_PORT: '17734',
        COSYNCING_REVIEW_STATE_HOME: reviewState,
        COSYNCING_REVIEW_CACHE_DIR: reviewCache,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    check(
      'review launcher executable refuses a live installed-port collision before mutation',
      exitCode !== 0
        && stderr.includes('refusing review startup while port 7734 has an active listener')
        && !stdout.includes('Build broker')
        && !stdout.includes('Restart local review broker')
        && !existsSync(reviewState)
        && !existsSync(reviewCache),
      `precondition=${precondition} exit=${exitCode} stdout=${stdout.trim()} stderr=${stderr.trim()}`,
    );
    // Refusing is only half the claim: whatever held the port must still hold it. When that is the
    // operator's own running broker, a launcher that "cleared the collision" would have taken their
    // product down to run a test. Re-binding is the check — it must still be refused.
    let stillHeld = false;
    try {
      Bun.serve({ port: 7734, hostname: '127.0.0.1', fetch: () => new Response('probe') }).stop(true);
    } catch {
      stillHeld = true;
    }
    check(
      'the refused launcher left the listener on the installed port untouched',
      stillHeld,
      `precondition=${precondition}`,
    );
  } finally {
    installedListener?.stop(true);
    rmSync(collisionTmp, { recursive: true, force: true });
  }
}

const tmp = mkdtempSync(join(tmpdir(), 'cosyncing-opencode-shim-runtime-'));
const binDir = join(tmp, 'bin');
const existingDir = join(tmp, 'work');
const missingPath = join(tmp, 'no-such-dir');
mkdirSync(binDir, { recursive: true });
mkdirSync(existingDir, { recursive: true });

// Fake `opencode` on PATH: echoes the forwarded argv ONE ARGUMENT PER LINE (via "$@", not $*), so the test
// can prove argument boundaries — a quoted multi-word arg must survive as a single argument.
const fake = join(binDir, 'opencode');
writeFileSync(fake, '#!/usr/bin/env bash\nfor a in "$@"; do printf \'ARG:%s\\n\' "$a"; done\n', { mode: 0o755 });
chmodSync(fake, 0o755);

// A tiny wrapper the shell sources + invokes, run as a SCRIPT FILE (not `-c`) so positional-parameter and
// $0 semantics are identical under bash and zsh. The shim path arrives via env to avoid $0/$1 differences.
const wrapper = join(tmp, 'run-opencode.sh');
writeFileSync(wrapper, 'source "$COSYNCING_SHIM"\nopencode "$@"\n');

// Reachable serve: the shim probes GET /session with `curl -f` (fails on >=400), so return 200.
let probes = 0;
let pathProbes = 0;
const serve = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (request) => {
  probes += 1;
  if (new URL(request.url).pathname === '/path') pathProbes += 1;
  return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
} });
if (typeof serve.port !== 'number') throw new Error('in-process serve did not bind a port');
const PORT: number = serve.port;
const URL_ = `http://127.0.0.1:${PORT}`;
const DEAD = 1; // reliably closed for a non-root user — the shim's reachability probe fails fast

// WSL with mirrored networking: 127.0.0.1 can be a Windows opencode.exe. Three serves answer GET /path the
// ways that matter: a Windows home (JSON-escaped, as OpenCode sends it), a Linux home, and no /path at all.
function pathServe(home: string | undefined): { port: number; stop: () => void } {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (request) => {
    if (new URL(request.url).pathname !== '/path') return Response.json([]);
    return home === undefined ? new Response('not found', { status: 404 }) : Response.json({ home, state: home });
  } });
  if (typeof server.port !== 'number') throw new Error('in-process serve did not bind a port');
  return { port: server.port, stop: () => server.stop(true) };
}
const windowsServe = pathServe('C:\\Users\\someone');
const linuxServe = pathServe('/home/someone');
const noPathServe = pathServe(undefined);

// A fake `wslpath` ahead of any real one, so the WSL cases run the same on every host. It answers `-w` the
// way the real one does for a distro path; a second one fails, as wslpath does for a path it cannot map.
const wslBin = join(tmp, 'wsl-bin');
const brokenWslBin = join(tmp, 'broken-wsl-bin');
mkdirSync(wslBin, { recursive: true });
mkdirSync(brokenWslBin, { recursive: true });
writeFileSync(join(wslBin, 'wslpath'), '#!/usr/bin/env bash\n[ "$1" = "-w" ] || exit 2\n'
  + 'printf \'\\\\\\\\wsl.localhost\\\\Test%s\\n\' "$(printf \'%s\' "$2" | tr / \'\\\\\')"\n', { mode: 0o755 });
writeFileSync(join(brokenWslBin, 'wslpath'), '#!/usr/bin/env bash\nexit 1\n', { mode: 0o755 });
const windowsForm = (path: string): string => `\\\\wsl.localhost\\Test${path.replace(/\//g, '\\')}`;

async function runShim(shell: string, argv: string[], port: number, extraEnv: Record<string, string> = {}): Promise<{ argv: string[]; stderr: string }> {
  // Async spawn (NOT spawnSync): the reachability probe curls the in-process Bun.serve, so the parent event
  // loop must keep running to answer it — spawnSync would freeze the loop and every probe would fail.
  const proc = Bun.spawn([shell, wrapper, ...argv], {
    cwd: tmp, // a clean cwd so single args like `serve`/`run` are never mistaken for an existing directory
    // Pin PWD to the spawn cwd so the bare-invocation `--dir "$PWD"` assertion is deterministic.
    env: { ...process.env, HOME: tmp, XDG_STATE_HOME: join(tmp, 'state'), PWD: tmp, COSYNCING_SHIM: SHIM, PATH: `${binDir}:${process.env.PATH ?? ''}`, COSYNCING_OPENCODE_PORT: String(port), ...extraEnv },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  const forwarded = stdout.split('\n').filter((l) => l.startsWith('ARG:')).map((l) => l.slice('ARG:'.length));
  return { argv: forwarded, stderr };
}
const eq = (a: string[], b: string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

async function runMatrix(shell: string): Promise<void> {
  const P = `[${shell}] `;
  // --- serve reachable: redirect the two bare-TUI shapes, pass everything else through ---
  const bare = await runShim(shell, [], PORT);
  check(P + 'reachable + 0 args -> attach scoped to $PWD', eq(bare.argv, ['attach', URL_, '--dir', tmp]), bare.argv.join(' | '));

  const dir = await runShim(shell, [existingDir], PORT);
  check(P + 'reachable + 1 dir arg -> attach --dir <dir>', eq(dir.argv, ['attach', URL_, '--dir', existingDir]), dir.argv.join(' | '));

  const flag = await runShim(shell, ['--help'], PORT);
  check(P + 'reachable + a flag passes through', eq(flag.argv, ['--help']), flag.argv.join(' | '));

  const sub = await runShim(shell, ['run', 'hello world'], PORT);
  check(P + 'reachable + subcommand passes through AND preserves arg boundaries', eq(sub.argv, ['run', 'hello world']), `argc=${sub.argv.length} argv=${sub.argv.join(' | ')}`);

  const serveArg = await runShim(shell, ['serve'], PORT);
  check(P + 'reachable + `serve` passes through (never self-redirects the serve)', eq(serveArg.argv, ['serve']), serveArg.argv.join(' | '));

  const attachArg = await runShim(shell, ['attach', 'http://x'], PORT);
  check(P + 'reachable + `attach ...` passes through (no double-attach)', eq(attachArg.argv, ['attach', 'http://x']), attachArg.argv.join(' | '));

  const twoArgs = await runShim(shell, ['foo', 'bar'], PORT);
  check(P + 'reachable + >=2 args passes through', eq(twoArgs.argv, ['foo', 'bar']), twoArgs.argv.join(' | '));

  const nonDir = await runShim(shell, [missingPath], PORT);
  check(P + 'reachable + a single non-dir arg passes through', eq(nonDir.argv, [missingPath]), nonDir.argv.join(' | '));

  // --- serve unreachable: warn + start a private instance, NEVER attach ---
  const deadBare = await runShim(shell, [], DEAD);
  check(P + 'unreachable + 0 args -> passthrough (no attach)', deadBare.argv.length === 0, deadBare.argv.join(' | '));
  check(P + 'unreachable warns on stderr', /unreachable/i.test(deadBare.stderr), deadBare.stderr.trim().slice(0, 120));

  const deadDir = await runShim(shell, [existingDir], DEAD);
  check(P + 'unreachable + 1 dir arg -> passthrough, not attach --dir', eq(deadDir.argv, [existingDir]), deadDir.argv.join(' | '));

  // A live V2 registration wins even while the old V1 endpoint still answers.
  for (const stateHome of [join(tmp, 'state'), '']) {
    const registration = join(stateHome || join(tmp, '.local', 'state'), 'opencode', 'service.json');
    mkdirSync(join(registration, '..'), { recursive: true });
    writeFileSync(registration, JSON.stringify({ pid: process.pid }));
    const before = probes;
    for (const args of [[], [existingDir]]) {
      const result = await runShim(shell, args, PORT, { XDG_STATE_HOME: stateHome });
      check(P + `live V2 registration (${stateHome ? 'XDG' : 'HOME'}) passes through silently`, eq(result.argv, args) && result.stderr === '');
    }
    check(P + 'live V2 registration bypasses the V1 probe', probes === before);
    writeFileSync(registration, '{"pid":2147483647}');
    const dead = await runShim(shell, [], PORT, { XDG_STATE_HOME: stateHome });
    check(P + 'dead registration retains V1 routing', eq(dead.argv, ['attach', URL_, '--dir', tmp]));
    writeFileSync(registration, '{"pid":0}');
    const stale = await runShim(shell, [], PORT, { XDG_STATE_HOME: stateHome });
    check(P + 'invalid registration retains V1 routing', eq(stale.argv, ['attach', URL_, '--dir', tmp]));
    rmSync(registration);
  }

  // --- WSL: a serve reporting a Windows home is given the folder in Windows form; any other keeps the Linux path ---
  const wslPath = { PATH: `${wslBin}:${binDir}:${process.env.PATH ?? ''}` };
  const brokenWslPath = { PATH: `${brokenWslBin}:${binDir}:${process.env.PATH ?? ''}` };
  const windowsUrl = `http://127.0.0.1:${windowsServe.port}`;
  const winBare = await runShim(shell, [], windowsServe.port, wslPath);
  check(P + 'WSL + Windows serve + 0 args -> attach --dir in Windows form',
    eq(winBare.argv, ['attach', windowsUrl, '--dir', windowsForm(tmp)]), winBare.argv.join(' | '));
  const winDir = await runShim(shell, [existingDir], windowsServe.port, wslPath);
  check(P + 'WSL + Windows serve + 1 dir arg -> attach --dir <dir> in Windows form',
    eq(winDir.argv, ['attach', windowsUrl, '--dir', windowsForm(existingDir)]), winDir.argv.join(' | '));
  const winFlag = await runShim(shell, ['--help'], windowsServe.port, wslPath);
  check(P + 'WSL + Windows serve + a flag still passes through untouched', eq(winFlag.argv, ['--help']), winFlag.argv.join(' | '));
  const winBroken = await runShim(shell, [], windowsServe.port, brokenWslPath);
  check(P + 'WSL + Windows serve + wslpath failing -> attach with the Linux path',
    eq(winBroken.argv, ['attach', windowsUrl, '--dir', tmp]), winBroken.argv.join(' | '));
  const linuxHome = await runShim(shell, [], linuxServe.port, wslPath);
  check(P + 'WSL + Linux serve -> attach with the Linux path',
    eq(linuxHome.argv, ['attach', `http://127.0.0.1:${linuxServe.port}`, '--dir', tmp]), linuxHome.argv.join(' | '));
  const noPath = await runShim(shell, [], noPathServe.port, wslPath);
  check(P + 'WSL + a serve without /path -> still attaches, with the Linux path',
    eq(noPath.argv, ['attach', `http://127.0.0.1:${noPathServe.port}`, '--dir', tmp]), noPath.argv.join(' | '));
  const wslDead = await runShim(shell, [], DEAD, wslPath);
  check(P + 'WSL + unreachable serve -> passthrough with the warning',
    wslDead.argv.length === 0 && /unreachable/i.test(wslDead.stderr), wslDead.stderr.trim().slice(0, 120));
  // Outside WSL the shim never asks /path. Only provable where no real wslpath is on PATH.
  if (!Bun.which('wslpath')) {
    const before = pathProbes;
    const plain = await runShim(shell, [], PORT);
    check(P + 'without wslpath the shim keeps the /session probe and never asks /path',
      eq(plain.argv, ['attach', URL_, '--dir', tmp]) && pathProbes === before, `pathProbes=${pathProbes - before}`);
  } else {
    check(P + 'no-wslpath /path check skipped (this host has wslpath)', true);
  }

  // --- port override is honored (attach targets the COSYNCING_OPENCODE_PORT the managed rc block pins) ---
  check(P + 'attach target reflects the COSYNCING_OPENCODE_PORT override', bare.argv.includes(URL_), bare.argv.join(' | '));

  // --- host override: an IPv6 literal is bracketed in the endpoint URL (the ::1 case). The DEAD port makes it
  //     unreachable, and the shim's warning surfaces the exact URL it dialed, proving the bracketing. ---
  const v6 = await runShim(shell, [], DEAD, { COSYNCING_OPENCODE_HOST: '::1' });
  check(P + 'IPv6 host override is bracketed in the endpoint URL', /http:\/\/\[::1\]:1\b/.test(v6.stderr) && v6.argv.length === 0, v6.stderr.trim().slice(0, 120));
}

try {
  await runMatrix('bash');
  if (Bun.which('zsh')) await runMatrix('zsh');
  else check('zsh matrix skipped (zsh not installed)', true, 'rc block still valid; zsh users get it when zsh is present');
} catch (err) {
  check('shim runtime test completed without exception', false, String(err));
} finally {
  serve.stop(true);
  windowsServe.stop();
  linuxServe.stop();
  noPathServe.stop();
  rmSync(tmp, { recursive: true, force: true });
  const failed = assertions.filter((a) => !a.ok).length;
  console.log(`\n${assertions.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
