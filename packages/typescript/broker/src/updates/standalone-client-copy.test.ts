/** What cosy update and cosy doctor may say about a downloaded desktop app enrolled for in-app updates. */
import { afterEach, describe, expect, test } from 'bun:test';
import type { SetupDiagnosisContext } from '@cosyncing/adapter-api';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { translateDoctorTextToChinese } from '../cli/cli-i18n.ts';
import {
  desktopClientUpdateChecks, inspectStandaloneClientCopy, standaloneClientReceiptPath,
} from './standalone-client-copy.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'cosyncing-standalone-copy-')); roots.push(root);
  const env = { HOME: join(root, 'home'), XDG_DATA_HOME: join(root, 'data') };
  const app = join(root, 'Downloads', 'cosyncing');
  const executable = join(app, 'cosyncing');
  mkdirSync(app, { recursive: true });
  writeFileSync(executable, 'enrolled build');
  const enroll = (receipt: Record<string, unknown> = {}) => {
    const path = standaloneClientReceiptPath(env, 'linux')!;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, installationId: 'fixture', host: 'linux-x64', root: app,
      executable, version: '2.0.0', executableSha256: createHash('sha256').update('enrolled build').digest('hex'),
      enrolledAt: '2026-12-10T00:00:00.000Z', ...receipt }));
  };
  const context = { effects: 'forbidden', platform: 'linux', arch: 'x64', env, homeDir: env.HOME } as unknown as SetupDiagnosisContext;
  return { root, env, app, executable, enroll, context, home: join(root, 'state') };
}

describe('a downloaded desktop copy', () => {
  test('is found where the app\'s own support directory is on each platform', () => {
    const f = fixture();
    const tail = ['updates', 'standalone', 'standalone-receipt.json'];
    expect(standaloneClientReceiptPath(f.env, 'linux')).toBe(join(f.env.XDG_DATA_HOME, 'com.cosyncing.client', ...tail));
    // An older build created the executable-name directory; path_provider keeps using it until the id one exists.
    mkdirSync(join(f.env.XDG_DATA_HOME, 'cosyncing'), { recursive: true });
    expect(standaloneClientReceiptPath(f.env, 'linux')).toBe(join(f.env.XDG_DATA_HOME, 'cosyncing', ...tail));
    mkdirSync(join(f.env.XDG_DATA_HOME, 'com.cosyncing.client'), { recursive: true });
    expect(standaloneClientReceiptPath(f.env, 'linux')).toBe(join(f.env.XDG_DATA_HOME, 'com.cosyncing.client', ...tail));
    expect(standaloneClientReceiptPath({ HOME: '/fixture/mac-home' }, 'darwin'))
      .toBe(join('/fixture/mac-home', 'Library', 'Application Support', 'com.cosyncing.client', ...tail));
    expect(standaloneClientReceiptPath({ APPDATA: 'C:\\fixture\\AppData\\Roaming' }, 'win32'))
      .toBe(win32.join('C:\\fixture\\AppData\\Roaming', 'cosyncing', 'Cosyncing', ...tail));
    expect(standaloneClientReceiptPath({}, 'win32')).toBeUndefined();
  });

  test('is current only while the enrolled executable keeps its bytes', () => {
    const f = fixture();
    expect(inspectStandaloneClientCopy(f.env, 'linux')).toBeUndefined();
    f.enroll();
    expect(inspectStandaloneClientCopy(f.env, 'linux')).toEqual({ root: f.app, version: '2.0.0', current: true });
    writeFileSync(f.executable, 'replaced by hand');
    expect(inspectStandaloneClientCopy(f.env, 'linux')?.current).toBe(false);
    rmSync(f.executable);
    expect(inspectStandaloneClientCopy(f.env, 'linux')?.current).toBe(false);
    f.enroll({ schemaVersion: 2 });
    expect(inspectStandaloneClientCopy(f.env, 'linux')).toBeUndefined();
  });

  test('gets a doctor line, in both languages, and nothing is said where there is none', () => {
    const f = fixture();
    expect(desktopClientUpdateChecks(f.home, f.context)).toEqual([]);
    f.enroll();
    const [current] = desktopClientUpdateChecks(f.home, f.context);
    expect(current).toMatchObject({ id: 'state.desktop-client-standalone', status: 'pass',
      detailCode: 'desktop-client-updates-itself' });
    expect(current!.summary).toContain(f.app);
    writeFileSync(f.executable, 'replaced by hand');
    const [stale] = desktopClientUpdateChecks(f.home, f.context);
    // Not a setup problem: a warning would read as "setup recommended" after cosy update.
    expect(stale).toMatchObject({ status: 'skip', detailCode: 'desktop-client-enrollment-stale' });
    for (const text of [current!.summary, stale!.summary, stale!.remediation!.message]) {
      expect(translateDoctorTextToChinese(text)).toBeDefined();
    }
    expect(translateDoctorTextToChinese(
      'The desktop client at /fixture/state/client was installed with the server; cosy update updates it.',
    )).toContain('/fixture/state/client');
  });
});
