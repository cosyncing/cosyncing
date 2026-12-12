/**
 * Where a stable release is fetched from, in order: the project's download mirror, then GitHub.
 *
 * The same order as the app's `stableReleaseSources` (stable_release_manifest.dart), over the layout the
 * release-mirror workflow writes: every asset of a promoted `broker-v<version>` release under
 * `https://dl.cosyncing.com/broker-v<version>/<name>`, and GitHub's latest manifest under `latest/`.
 *
 * A source is only a transport. The manifest signature and the sizes and digests it names decide what is
 * installed, so every caller verifies each copy before accepting it, and a wrong or missing copy costs a
 * fallback, never a bad install. Mirror URLs are derived from an official GitHub release URL by tag and
 * asset name, never read from the manifest, which stays the same signed bytes everywhere. The URL that was
 * asked for is always the last resort, so anything the mirror does not hold (a candidate that was never
 * promoted, a fixture feed, a manifest URL given on the command line) is fetched exactly as before.
 */
import { ReleaseSourcesError, releaseDownloadAttempt, type ReleaseDownloadAttempt } from './release-download.ts';

const MIRROR = 'https://dl.cosyncing.com/';
const RELEASES = '/cosyncing/cosyncing/releases/';
const PINNED = /^download\/(broker-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\/([A-Za-z0-9._-]+)$/;
const LATEST = /^latest\/download\/(release-manifest\.json(?:\.sig)?)$/;

/** The URLs to try for `url`, mirror first; just `url` when the mirror holds no copy of it. */
export function releaseSourceUrls(url: string): string[] {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return [url]; }
  if (parsed.protocol !== 'https:' || parsed.host !== 'github.com' || parsed.username || parsed.password
      || parsed.search || parsed.hash || !parsed.pathname.startsWith(RELEASES)) return [url];
  const path = parsed.pathname.slice(RELEASES.length);
  const pinned = PINNED.exec(path);
  if (pinned) return [`${MIRROR}${pinned[1]}/${pinned[2]}`, url];
  const latest = LATEST.exec(path);
  if (latest) return [`${MIRROR}latest/${latest[1]}`, url];
  return [url];
}

/**
 * The first answer `attempt` accepts, trying each source for `url` in order. `attempt` downloads AND
 * verifies, so a copy that is unreachable, oversized or does not match the signed digest moves on to the
 * next source. When every source fails, a {@link ReleaseSourcesError} is thrown: its message is the last
 * failure's code, as it always was, and it keeps every source's failure so a summary can name each host
 * and what happened there.
 */
export async function fromReleaseSources<T>(url: string, attempt: (source: string) => Promise<T>): Promise<T> {
  const attempts: ReleaseDownloadAttempt[] = [];
  let failure: unknown = new Error('release-download-unavailable');
  for (const source of releaseSourceUrls(url)) {
    try { return await attempt(source); } catch (error) {
      failure = error;
      attempts.push(releaseDownloadAttempt(source, error));
    }
  }
  if (!(failure instanceof Error)) throw failure;
  throw new ReleaseSourcesError(attempts, failure);
}
