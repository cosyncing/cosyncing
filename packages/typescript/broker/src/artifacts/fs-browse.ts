/**
 * Workspace browser helpers for the broker W3 read-only API.
 *
 * This module intentionally avoids `stat` and follows the same trust boundary style as
 * `hub.ts`: resolve-path is checked against session cwd, and `lstat` is used so symlink hops are not
 * followed. All helpers are path-local, non-writing, and throw narrow typed errors for precise API
 * responses.
 *
 * With a {@link FileReach}, a single file outside the workspace, or behind a link, can be read too.
 * Folders are listed and searched only inside the workspace.
 */
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { readdir, readlink, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import type { FolderListing, FsDirEntry, FsDirectoryResult, FsNodeInfo, FsReadResult, FsRejectCode } from '@cosyncing/protocol';

export const DEFAULT_FS_READ_CAP_BYTES = 1024 * 1024;

export class DownloadRangeError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export interface DownloadByteRange {
  start: number;
  end: number;
}

/** Parse one RFC 9110 byte range. Multipart ranges are intentionally unsupported and fail 416. */
export function parseDownloadRange(raw: string | null, size: number): DownloadByteRange | undefined {
  if (!raw) return undefined;
  if (!Number.isSafeInteger(size) || size < 0) throw new DownloadRangeError('invalid representation size');
  const match = /^bytes=(\d*)-(\d*)$/.exec(raw.trim());
  if (!match || raw.includes(',')) throw new DownloadRangeError('only one bytes range is supported');
  const first = match[1]!;
  const last = match[2]!;
  if (!first && !last) throw new DownloadRangeError('byte range has no boundary');
  if (size === 0) throw new DownloadRangeError('empty representation has no satisfiable byte range');

  if (!first) {
    const suffix = Number(last);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) throw new DownloadRangeError('invalid suffix byte range');
    const length = Math.min(suffix, size);
    return { start: size - length, end: size - 1 };
  }

  const start = Number(first);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) throw new DownloadRangeError('byte range starts beyond the representation');
  if (!last) return { start, end: size - 1 };
  const requestedEnd = Number(last);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) throw new DownloadRangeError('invalid byte range end');
  return { start, end: Math.min(requestedEnd, size - 1) };
}

/** If-Range accepts an exact strong ETag or a date not older than the representation. */
export function ifRangeMatches(raw: string | null, etag: string, mtimeMs: number): boolean {
  if (!raw) return true;
  const value = raw.trim();
  if (!value || value.startsWith('W/')) return false;
  if (value.startsWith('"')) return value === etag;
  const dateMs = Date.parse(value);
  if (!Number.isFinite(dateMs)) return false;
  return Math.floor(mtimeMs / 1000) <= Math.floor(dateMs / 1000);
}

const UTF8_CONTROL_ALLOWLIST = new Set([
  0x09, // tab
  0x0a, // lf
  0x0d, // cr
]);

export class FsBrowseError extends Error {
  constructor(
    readonly code: FsRejectCode,
    message: string,
  ) {
    super(message);
  }
}

export interface FsDownloadResult {
  path: string;
  abs: string;
  fd: number;
  size: number;
  mtimeMs: number;
  etag: string;
}

const normalizeRelPath = (path: string | null | undefined): string => {
  const raw = typeof path === 'string' ? path : '';
  if (!raw) return '.';
  if (raw.includes('\0')) throw new FsBrowseError('BAD_PARAM', 'path contains a NUL byte');
  return raw;
};

function isWithin(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function toPosixPath(p: string): string {
  return p.split(sep).join('/');
}

/** Validate an already resolved target against the workspace jail without following any symlink component. */
export function validateResolvedWorkspacePath(baseDir: string, target: string): { abs: string; rel: string } {
  if (!baseDir) throw new FsBrowseError('NO_CWD', 'session has no workspace root');
  const base = resolve(baseDir);
  const abs = resolve(target);
  if (!isWithin(base, abs)) throw new FsBrowseError('PATH_ESCAPE', 'path escapes workspace root');

  const rel = relative(base, abs) || '.';
  const parts = toPosixPath(rel).split('/').filter(Boolean);
  let cursor = base;
  for (const part of parts) {
    cursor = resolve(cursor, part);
    if (!existsSync(cursor)) continue;
    const st = lstatSync(cursor);
    if (st.isSymbolicLink()) throw new FsBrowseError('PATH_SYMLINK', 'path crosses or ends at a symbolic link');
  }
  return { abs, rel: toPosixPath(rel) };
}

function assertSafePath(baseDir: string, requestedPath: string | null | undefined): { abs: string; rel: string } {
  if (!baseDir) throw new FsBrowseError('NO_CWD', 'session has no workspace root');
  const safe = normalizeRelPath(requestedPath);
  if (isAbsolute(safe)) throw new FsBrowseError('PATH_ESCAPE', 'absolute paths are not allowed');
  return validateResolvedWorkspacePath(baseDir, resolve(baseDir, safe));
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Ancestor chain of an absolute path, filesystem root first, the path itself last. */
function ancestorChain(target: string): string[] {
  const chain: string[] = [];
  let cursor = target;
  for (;;) {
    chain.push(cursor);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return chain.reverse();
}

/** Expand the broker host's own home. `~user` stays a literal relative name. */
function expandHome(raw: string): string {
  if (raw !== '~' && !raw.startsWith('~/') && !raw.startsWith(`~${sep}`)) return raw;
  const home = homedir();
  if (!home) return raw;
  return raw === '~' ? home : join(home, raw.slice(2));
}

/**
 * Whether a Windows path names another computer or a device. Merely looking at such a path signs in
 * to that computer with the user's account, and the path can come from a chat. The computer's own
 * WSL and the share that holds the workspace are known places.
 */
export function namesForeignShare(baseDir: string, target: string): boolean {
  const { root } = win32.parse(win32.normalize(target));
  return root.startsWith('\\\\') && !/^\\\\wsl(?:\.localhost|\$)\\/i.test(root)
    && root.toLowerCase() !== win32.parse(win32.normalize(baseDir)).root.toLowerCase();
}

/**
 * Rewrite an absolute or `~`-prefixed request into the workspace-relative form `assertSafePath`
 * already accepts. Transcript file mentions are overwhelmingly absolute (claude's `file_path`,
 * codex's `apply_patch` headers, dsh's `view.path`) and only the broker's host can decide what an
 * absolute path means: realpath, case, and `~` are all host facts.
 *
 * This is the single normalization step in the tree — the Windows port replaces this function, not
 * a second copy elsewhere. It narrows and widens nothing: a relative request is returned untouched,
 * and an absolute request outside the root still reaches `PATH_ESCAPE`, just at this step instead of
 * the unconditional absolute-path rejection inside `assertSafePath`.
 */
export function toWorkspaceRelative(baseDir: string, raw: string | null | undefined): string | null | undefined {
  if (typeof raw !== 'string' || !raw) return raw;
  // A NUL byte is `assertSafePath`'s BAD_PARAM, not ours; hand it back unexamined.
  if (raw.includes('\0')) return raw;

  const candidate = expandHome(raw);
  if (!isAbsolute(candidate)) return raw;

  if (!baseDir) throw new FsBrowseError('NO_CWD', 'session has no workspace root');
  if (process.platform === 'win32' && namesForeignShare(baseDir, candidate)) {
    throw new FsBrowseError('PATH_ESCAPE', 'network paths outside the workspace are not opened');
  }
  const target = resolve(candidate);
  const base = resolve(baseDir);
  if (isWithin(base, target)) return relative(base, target) || '.';

  // A workspace reached through a symlinked root (`/srv/x/proj` -> `/mnt/proj`) is still the same
  // workspace, whichever spelling the request or the roster used.
  const realBase = realpathOrSelf(base);
  if (realBase !== base && isWithin(realBase, target)) return relative(realBase, target) || '.';

  // The request may spell the root through a symlink the base does not name. Walk the target's
  // ancestors from the filesystem root down to its longest existing prefix and stop at the FIRST one
  // that lands inside the workspace: everything below that point stays literal, so the per-segment
  // symlink walk in `validateResolvedWorkspacePath` still sees — and still refuses — every symlink
  // inside the jail.
  for (const prefix of ancestorChain(target)) {
    if (!existsSync(prefix)) break;
    const real = realpathOrSelf(prefix);
    if (!isWithin(realBase, real)) continue;
    const inside = relative(realBase, real);
    const tail = relative(prefix, target);
    if (!tail) return inside || '.';
    return inside ? join(inside, tail) : tail;
  }

  throw new FsBrowseError('PATH_ESCAPE', 'path escapes workspace root');
}

/** Lets a request reach single files outside the workspace. Without one, today's workspace limits hold. */
export interface FileReach {
  /** This broker's state folder. It holds the credentials that make a device the owner. */
  stateHome: string;
}

/** Parts of a state folder that hold the files of conversations, not the broker's own. */
const CONVERSATION_FOLDERS = new Set(['inbox', 'session-outbox']);

/**
 * Whether a real path belongs to the broker itself. A state folder is recognised by the token in it,
 * so another spelling of its path, or a second broker on the same computer, makes no difference.
 * What a session's own workspace holds stays readable, wherever that workspace is: only folders
 * from `workspace` down are looked at when it is given.
 */
function belongsToBroker(abs: string, { stateHome }: FileReach, workspace?: string): boolean {
  // Linux shows a process's environment and memory as files, this broker's with its token included.
  if (process.platform === 'linux' && isWithin('/proc', abs)) return true;
  const home = realPath(stateHome) ?? resolve(stateHome);
  const chain = ancestorChain(abs);
  return chain.some((folder, index) =>
    (!workspace || isWithin(workspace, folder))
    && (folder === home || existsSync(join(folder, 'secrets', 'broker-token')))
    && !CONVERSATION_FOLDERS.has(basename(chain[index + 1] ?? '')));
}

/** The path the system uses, with links, letter case and Windows short names resolved. */
function realPath(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    // Some Windows file systems, WSL's among them, only answer the plain walk.
    try {
      return realpathSync(path);
    } catch {
      return undefined;
    }
  }
}

/**
 * The file a request names. `rel` is workspace-relative, or absolute for a file only `reach` opens.
 * `refusal` is then the workspace's own answer, which still holds for a folder.
 */
function locate(baseDir: string, raw: string | null | undefined, reach?: FileReach): { abs: string; rel: string; refusal?: FsBrowseError } {
  try {
    const inside = assertSafePath(baseDir, toWorkspaceRelative(baseDir, raw));
    // A session can run in the home folder, with the state folder inside its workspace.
    if (reach && belongsToBroker(realPath(inside.abs) ?? inside.abs, reach, realPath(baseDir))) throw brokerOnly();
    return inside;
  } catch (error) {
    if (!reach || typeof raw !== 'string' || !(error instanceof FsBrowseError)
      || error.code !== 'PATH_ESCAPE' && error.code !== 'PATH_SYMLINK') throw error;
    const requested = resolve(baseDir, expandHome(raw));
    if (process.platform === 'win32' && namesForeignShare(baseDir, requested)) throw error;
    const abs = realPath(requested);
    if (!abs) throw new FsBrowseError('NOT_FOUND', `path not found: ${toPosixPath(requested)}`);
    if (belongsToBroker(abs, reach)) throw brokerOnly();
    return { abs, rel: toPosixPath(requested), refusal: error };
  }
}

const brokerOnly = () => new FsBrowseError('PATH_ESCAPE', 'path escapes workspace root into the folder of the broker itself');

function nodeInfo(abs: string, rel: string): FsNodeInfo {
  let st;
  try {
    st = lstatSync(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new FsBrowseError('NOT_FOUND', `path not found: ${rel}`);
    throw err;
  }
  if (st.isSymbolicLink()) throw new FsBrowseError('PATH_SYMLINK', 'path is a symbolic link');
  return {
    path: rel,
    type: st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other',
    size: st.size,
    mtimeMs: st.mtimeMs,
    isDirectory: st.isDirectory(),
    isRegularFile: st.isFile(),
    isSymbolicLink: false,
  };
}

export function readSessionStat(cwd: string, rawPath: string | null | undefined, reach?: FileReach): FsNodeInfo {
  const { abs, rel, refusal } = locate(cwd, rawPath, reach);
  const info = nodeInfo(abs, rel);
  if (refusal && info.isDirectory) throw refusal;
  return info;
}

/** More names than anybody reads. The answer says when a folder has more. */
const FOLDER_LIMIT = 2000;

/**
 * The folders in a folder, for choosing where a session starts. The caller has already resolved
 * what was typed into `abs`. Files are never named.
 */
export async function listFolders(abs: string, stateHome: string): Promise<FolderListing> {
  const foreign = (path: string) => process.platform === 'win32' && namesForeignShare(homedir(), path);
  if (foreign(abs)) throw new FsBrowseError('PATH_ESCAPE', 'folders on other computers are not listed');
  if (belongsToBroker(realPath(abs) ?? abs, { stateHome })) throw new FsBrowseError('PATH_ESCAPE', 'the folder of the broker itself is not listed');
  const parent = dirname(abs);
  const answer = { path: abs, ...(parent !== abs && { parent }) };
  let entries;
  try {
    entries = await readdir(abs, { withFileTypes: true });
  } catch (error) {
    // A folder this account may not read is still one a session can start in.
    const { code } = error as NodeJS.ErrnoException;
    return { ...answer, exists: code === 'EACCES' || code === 'EPERM', folders: [] };
  }
  const leadsToFolder = async (name: string) => {
    const link = join(abs, name);
    try {
      return !foreign(await readlink(link)) && (await stat(link)).isDirectory();
    } catch {
      return false;
    }
  };
  const names = await Promise.all(entries.map(async entry =>
    entry.isDirectory() || entry.isSymbolicLink() && await leadsToFolder(entry.name) ? entry.name : undefined));
  const folders = names.filter(name => name !== undefined).sort((a, b) => a.localeCompare(b));
  return { ...answer, exists: true, folders: folders.slice(0, FOLDER_LIMIT), ...(folders.length > FOLDER_LIMIT && { truncated: true }) };
}

export function readSessionDirectory(cwd: string, rawPath: string | null | undefined): FsDirectoryResult {
  const { abs, rel } = assertSafePath(cwd, toWorkspaceRelative(cwd, rawPath));
  const st = (() => {
    try {
      return lstatSync(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new FsBrowseError('NOT_FOUND', `path not found: ${rel}`);
      throw err;
    }
  })();
  if (st.isSymbolicLink()) throw new FsBrowseError('PATH_SYMLINK', 'path is a symbolic link');
  if (!st.isDirectory()) throw new FsBrowseError('NOT_DIRECTORY', `not a directory: ${rel}`);

  const cwdAbs = resolve(cwd);
  const entries: FsDirEntry[] = [];
  for (const name of readdirSync(abs)) {
    const child = resolve(abs, name);
    let childInfo;
    try {
      childInfo = lstatSync(child);
    } catch {
      continue;
    }
    const type = childInfo.isDirectory() ? 'directory' : childInfo.isFile() ? 'file' : childInfo.isSymbolicLink() ? 'symlink' : 'other';
    entries.push({
      name,
      path: toPosixPath(relative(cwdAbs, child)),
      type,
      size: childInfo.size,
      mtimeMs: childInfo.mtimeMs,
    });
  }

  return {
    path: rel,
    stat: {
      path: rel,
      type: 'directory',
      size: st.size,
      mtimeMs: st.mtimeMs,
      isDirectory: true,
      isRegularFile: false,
      isSymbolicLink: false,
    },
    entries: entries.sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export function readSessionFile(
  cwd: string,
  rawPath: string | null | undefined,
  maxBytes: number,
  capBytes = DEFAULT_FS_READ_CAP_BYTES,
  reach?: FileReach,
): FsReadResult {
  const { abs, rel } = locate(cwd, rawPath, reach);
  const safeCap = Number.isFinite(capBytes) ? Math.max(1, Math.floor(capBytes)) : DEFAULT_FS_READ_CAP_BYTES;
  const maxRaw = Number.isFinite(maxBytes) ? Math.max(1, Math.floor(maxBytes)) : safeCap;
  const max = Math.min(maxRaw, safeCap);
  const st = nodeInfo(abs, rel);
  if (!st.isRegularFile) throw new FsBrowseError('NOT_REGULAR_FILE', `not a regular file: ${rel}`);
  const wantBytes = Math.min(st.size, max);
  const bytes = new Uint8Array(wantBytes);
  const fd = openSync(abs, 'r');
  try {
    const n = readSync(fd, bytes, 0, wantBytes, 0);
    const out = n === wantBytes ? bytes : bytes.slice(0, n);
    const utf8 = looksUtf8ish(out);
    if (utf8) {
      return {
        path: rel,
        size: st.size,
        limit: max,
        truncated: st.size > n,
        encoding: 'utf8',
        data: new TextDecoder().decode(out),
      };
    }
    return {
      path: rel,
      size: st.size,
      limit: max,
      truncated: st.size > n,
      encoding: 'base64',
      data: Buffer.from(out).toString('base64'),
    };
  } finally {
    closeSync(fd);
  }
}

export function prepareSessionDownload(
  baseDir: string,
  rawPath: string | null | undefined,
  maxBytes: number,
  reach?: FileReach,
): FsDownloadResult {
  const { abs, rel } = locate(baseDir, rawPath, reach);
  let st;
  try {
    st = lstatSync(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new FsBrowseError('NOT_FOUND', `path not found: ${rel}`);
    throw err;
  }
  if (st.isSymbolicLink()) throw new FsBrowseError('PATH_SYMLINK', 'path is a symbolic link');
  if (!st.isFile()) throw new FsBrowseError('NOT_REGULAR_FILE', `not a regular file: ${rel}`);
  const safeMax = Number.isFinite(maxBytes) ? Math.max(1, Math.floor(maxBytes)) : DEFAULT_FS_READ_CAP_BYTES;
  if (st.size > safeMax) throw new FsBrowseError('FS_DOWNLOAD_TOO_LARGE', `download exceeds COSYNCING_FS_DOWNLOAD_MAX_BYTES (${safeMax})`);
  const fd = (() => {
    try {
      return openSync(abs, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ELOOP') throw new FsBrowseError('PATH_SYMLINK', 'path is a symbolic link');
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new FsBrowseError('NOT_FOUND', `path not found: ${rel}`);
      throw err;
    }
  })();
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new FsBrowseError('NOT_REGULAR_FILE', `not a regular file: ${rel}`);
    if (opened.dev !== st.dev || opened.ino !== st.ino) throw new FsBrowseError('NOT_FOUND', `path changed during download open: ${rel}`);
    if (opened.size > safeMax) throw new FsBrowseError('FS_DOWNLOAD_TOO_LARGE', `download exceeds COSYNCING_FS_DOWNLOAD_MAX_BYTES (${safeMax})`);
    const validator = [opened.dev, opened.ino, opened.size, opened.mtimeMs, opened.ctimeMs].join('\0');
    const etag = `"${createHash('sha256').update(validator).digest('base64url')}"`;
    return { path: rel, abs, fd, size: opened.size, mtimeMs: opened.mtimeMs, etag };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

export function looksUtf8ish(bytes: Uint8Array): boolean {
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!decoded || bytes.includes(0)) return false;
    let suspicious = 0;
    for (const ch of decoded) {
      const c = ch.codePointAt(0) ?? 0;
      if (c === 0xfffd) return false;
      if (c < 0x20 && !UTF8_CONTROL_ALLOWLIST.has(c)) {
        suspicious += 1;
      }
    }
    return suspicious <= Math.max(1, Math.floor(decoded.length * 0.05));
  } catch {
    return false;
  }
}

/** Small smoke helper: detect impossible paths in a way that mirrors the broker-facing helper checks. */
export function validateBrowsePath(cwd: string, raw: string | null | undefined): { abs: string; rel: string } {
  if (typeof cwd !== 'string') throw new Error('cwd is required');
  return assertSafePath(cwd, toWorkspaceRelative(cwd, raw));
}
