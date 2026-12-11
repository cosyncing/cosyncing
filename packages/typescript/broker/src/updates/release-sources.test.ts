/** Where server and desktop update downloads are fetched from: the download mirror first, then GitHub. */
import { describe, expect, test } from 'bun:test';
import { fromReleaseSources, releaseSourceUrls } from './release-sources.ts';

const GITHUB = 'https://github.com/cosyncing/cosyncing/releases/';

describe('release sources', () => {
  test('a promoted release asset and the latest manifest have a mirror copy, tried first', () => {
    expect(releaseSourceUrls(`${GITHUB}download/broker-v0.11.0/cosyncing-client-0.11.0-linux-x64.tar.gz`)).toEqual([
      'https://dl.cosyncing.com/broker-v0.11.0/cosyncing-client-0.11.0-linux-x64.tar.gz',
      `${GITHUB}download/broker-v0.11.0/cosyncing-client-0.11.0-linux-x64.tar.gz`,
    ]);
    expect(releaseSourceUrls(`${GITHUB}download/broker-v0.11.0-rc.1/release-manifest.json`)).toEqual([
      'https://dl.cosyncing.com/broker-v0.11.0-rc.1/release-manifest.json',
      `${GITHUB}download/broker-v0.11.0-rc.1/release-manifest.json`,
    ]);
    expect(releaseSourceUrls(`${GITHUB}latest/download/release-manifest.json`)).toEqual([
      'https://dl.cosyncing.com/latest/release-manifest.json',
      `${GITHUB}latest/download/release-manifest.json`,
    ]);
  });

  test('anything the mirror does not hold is fetched only where it was asked for', () => {
    for (const url of [
      'https://fixture.invalid/manifest.json',
      'https://releases.example/broker-v1.0.0/release-manifest.json',
      // Only the latest manifest pair lives under latest/; other latest assets are GitHub's.
      `${GITHUB}latest/download/cosyncing-linux-x64`,
      'https://github.com/someone/fork/releases/download/broker-v1.0.0/release-manifest.json',
      'http://github.com/cosyncing/cosyncing/releases/download/broker-v1.0.0/release-manifest.json',
      `${GITHUB}download/broker-v1.0.0/release-manifest.json?token=x`,
      `${GITHUB}download/client-v1.0.0/release-manifest.json`,
      `${GITHUB}download/broker-v1.0.0/nested/release-manifest.json`,
      'not a url',
    ]) expect(releaseSourceUrls(url)).toEqual([url]);
  });

  test('each source is tried in order until one copy is accepted', async () => {
    const url = `${GITHUB}download/broker-v1.0.0/release-manifest.json`;
    const tried: string[] = [];
    // A mirror copy that fails verification moves on, exactly like one that is unreachable.
    const value = await fromReleaseSources(url, async (source) => {
      tried.push(source);
      if (source.startsWith('https://dl.cosyncing.com/')) throw new Error('release-artifact-checksum-mismatch');
      return 'github copy';
    });
    expect(value).toBe('github copy');
    expect(tried).toEqual(['https://dl.cosyncing.com/broker-v1.0.0/release-manifest.json', url]);

    tried.length = 0;
    expect(await fromReleaseSources(url, async (source) => { tried.push(source); return 'mirror copy'; }))
      .toBe('mirror copy');
    expect(tried).toEqual(['https://dl.cosyncing.com/broker-v1.0.0/release-manifest.json']);

    let attempts = 0;
    await expect(fromReleaseSources(url, async () => {
      attempts++;
      throw new Error(attempts === 1 ? 'release-download-unavailable' : 'release-download-too-large');
    })).rejects.toThrow('release-download-too-large');
    expect(attempts).toBe(2);
  });
});
