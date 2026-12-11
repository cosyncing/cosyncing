/**
 * What the broker can say about how this host's desktop app gets updates.
 *
 * A desktop app the user downloaded and enabled in-app updates for keeps its enrollment receipt in its own
 * support directory, never in the broker's state. The paths below mirror Flutter's path_provider for the
 * client's identity (application id `com.cosyncing.client`; Windows CompanyName `cosyncing`, ProductName
 * `Cosyncing`). Read-only evidence for `cosy update` and `cosy doctor`: the app re-proves every field
 * before it replaces anything, and the broker never writes there.
 */
import type { SetupCheck, SetupDiagnosisContext } from '@cosyncing/adapter-api';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, win32 } from 'node:path';
import { inspectDesktopClient, type PreparedDesktopClient } from './desktop-client.ts';

export interface StandaloneClientCopy {
  root: string;
  version: string;
  /** False when the enrolled executable is gone or its bytes changed since enrollment. */
  current: boolean;
}

type Environment = Readonly<Record<string, string | undefined>>;

/** Where the client's standalone receipt lives on this platform, if anywhere. */
export function standaloneClientReceiptPath(env: Environment, platform: NodeJS.Platform = process.platform): string | undefined {
  const tail = ['updates', 'standalone', 'standalone-receipt.json'];
  if (platform === 'win32') return env.APPDATA ? win32.join(env.APPDATA, 'cosyncing', 'Cosyncing', ...tail) : undefined;
  const home = env.HOME || homedir();
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'com.cosyncing.client', ...tail);
  if (platform !== 'linux') return undefined;
  const data = env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : join(home, '.local', 'share');
  // path_provider uses the application id directory, or the executable-name one an older build created.
  const id = join(data, 'com.cosyncing.client');
  const legacy = join(data, 'cosyncing');
  return join(existsSync(id) || !existsSync(legacy) ? id : legacy, ...tail);
}

/** The enrolled downloaded copy on this host, or undefined when there is none or its receipt is unusable. */
export function inspectStandaloneClientCopy(
  env: Environment, platform: NodeJS.Platform = process.platform,
): StandaloneClientCopy | undefined {
  const path = standaloneClientReceiptPath(env, platform);
  if (!path) return undefined;
  let receipt: Record<string, unknown>;
  try {
    if (statSync(path).size > 16_384) return undefined;
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    receipt = value as Record<string, unknown>;
  } catch { return undefined; }
  const { root, executable, version, executableSha256 } = receipt;
  if (receipt.schemaVersion !== 1 || typeof root !== 'string' || typeof executable !== 'string'
      || typeof version !== 'string' || typeof executableSha256 !== 'string') return undefined;
  let current = false;
  try { current = createHash('sha256').update(readFileSync(executable)).digest('hex') === executableSha256; }
  catch { /* a missing executable is a stale enrollment */ }
  return { root, version, current };
}

/**
 * Doctor's desktop update lines: the installer's copy, updated with the server, and a downloaded copy
 * enrolled to replace itself from its own Updates screen (once a release supports its platform). Nothing
 * is reported on a host with neither, and nothing here is a setup problem.
 */
export function desktopClientUpdateChecks(home: string, context: SetupDiagnosisContext): SetupCheck[] {
  const checks: SetupCheck[] = [];
  // The diagnosis context's own user home, never the process's: doctor reads only the host it was given.
  const env = { ...context.env, HOME: context.env.HOME || context.homeDir };
  const platform = context.platform as NodeJS.Platform;
  let bundled: PreparedDesktopClient | undefined;
  // Only a recorded client: the legacy probe behind a missing receipt is the update's business, not doctor's.
  if (existsSync(join(home, 'client-receipt'))) {
    try { bundled = inspectDesktopClient({ home, env, platform, arch: context.arch }); }
    catch { bundled = undefined; }
  }
  if (bundled && !bundled.legacy) {
    checks.push({
      id: 'state.desktop-client-bundled',
      status: 'pass',
      detailCode: 'desktop-client-updated-with-server',
      summary: `The desktop client at ${bundled.receipt.path} was installed with the server; cosy update updates it.`,
    });
  }
  const copy = inspectStandaloneClientCopy(env, platform);
  if (copy?.current) {
    checks.push({
      id: 'state.desktop-client-standalone',
      status: 'pass',
      detailCode: 'desktop-client-updates-itself',
      summary: `The desktop client downloaded to ${copy.root} is updated from its own Updates screen; cosy update leaves it alone.`,
    });
  } else if (copy) {
    checks.push({
      id: 'state.desktop-client-standalone',
      status: 'skip',
      detailCode: 'desktop-client-enrollment-stale',
      summary: `The desktop client downloaded to ${copy.root} changed after its in-app updates were enabled.`,
      remediation: { kind: 'manual', message: 'Enable in-app updates again from its Updates screen, or download the new version.' },
    });
  }
  return checks;
}
