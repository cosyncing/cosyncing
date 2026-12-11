/**
 * Folder paths that cross the WSL boundary.
 *
 * A Windows process opens a WSL distro's files through the share `\\wsl.localhost\<distro>\`
 * (older WSL builds: `\\wsl$\<distro>\`), and inside the distro the Windows drives are mounted
 * at `/mnt/<letter>/` by default. Both directions happen in practice. A Windows OpenCode
 * serve reached from WSL over mirrored networking reports its sessions' folders in share form.
 * The same serve resolves a plain Linux path such as `/home/me` to `C:\home\me`, which does
 * not exist.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const WSL_SHARE = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/is;

let probedDistroName: string | null | undefined;

/**
 * This distro's name when the process runs inside WSL, else undefined. WSL sets
 * `WSL_DISTRO_NAME` for processes it starts, but not for a systemd user service such as the
 * installed broker. On a WSL kernel without it, `wslpath -w /` answers once (it needs no
 * environment) and the answer is kept for the process's life.
 */
export function wslDistroName(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform === 'win32') return undefined;
  const named = env.WSL_DISTRO_NAME?.trim();
  if (named) return named;
  if (platform !== 'linux') return undefined;
  if (probedDistroName === undefined) probedDistroName = probeWslDistroName() ?? null;
  return probedDistroName ?? undefined;
}

function probeWslDistroName(): string | undefined {
  try {
    if (!/microsoft|wsl/i.test(readFileSync('/proc/sys/kernel/osrelease', 'utf8'))) return undefined;
    const wslpath = ['/usr/bin/wslpath', '/bin/wslpath'].find((candidate) => existsSync(candidate));
    if (!wslpath) return undefined;
    const root = spawnSync(wslpath, ['-w', '/'], { encoding: 'utf8', timeout: 2_000, env: {} });
    const match = root.status === 0 ? WSL_SHARE.exec(root.stdout.trim()) : null;
    return match?.[1] || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Linux path for `\\wsl.localhost\<distro>\home\me` (or the `\\wsl$\` spelling) when the
 * share names `distro`, compared case-insensitively as Windows does; otherwise undefined.
 */
export function posixPathFromWslShare(path: string, distro: string): string | undefined {
  const match = WSL_SHARE.exec(path);
  if (!match || match[1]!.toLowerCase() !== distro.toLowerCase()) return undefined;
  return `/${(match[2] ?? '').replace(/\\/g, '/')}`;
}

/**
 * True for a Windows drive or UNC path (`C:\x`, `C:/x`, `C:`, `\\server\share`). A POSIX host
 * would read one as a relative name. A forward-slash `//x` is not matched: POSIX treats it as an
 * ordinary absolute path.
 */
export function isWindowsAbsolutePath(path: string): boolean {
  return /^[A-Za-z]:(?:[\\/]|$)/.test(path) || path.startsWith('\\\\');
}

/**
 * The path a Windows process opens for this distro's absolute `path`, as `wslpath -w` prints it
 * with the default automount: `/mnt/c/x` → `C:\x`, anything else → `\\wsl.localhost\<distro>\…`.
 */
export function windowsPathForWsl(path: string, distro: string): string {
  const drive = /^\/mnt\/([A-Za-z])(?:\/(.*))?$/s.exec(path);
  if (drive) return `${drive[1]!.toUpperCase()}:\\${(drive[2] ?? '').replace(/\/+/g, '\\')}`;
  return `\\\\wsl.localhost\\${distro}${path.replace(/\/+/g, '\\')}`;
}
