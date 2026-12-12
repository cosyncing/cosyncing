/** The Windows system proxy for release downloads, from `reg.exe` output fixtures: no registry is read here. */
import { describe, expect, test } from 'bun:test';
import {
  bypassedByNoProxy, bypassedByOverride, createSystemProxyFetch, parseInternetSettings, proxyFromServer,
  readWindowsProxySettings, regExePath, selectSystemProxy, type WindowsProxySettings,
} from './system-proxy.ts';

/** `reg.exe query "HKCU\...\Internet Settings"` as Windows prints it: CRLF, four-space columns, subkeys after. */
function regOutput(values: string[]): string {
  return [
    '',
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    '    DisableCachingOfSSLPages    REG_DWORD    0x0',
    '    IE5_UA_Backup_Flag    REG_SZ    5.0',
    '    User Agent    REG_SZ    Mozilla/4.0 (compatible; MSIE 8.0; Win32)',
    ...values,
    '    EnableNegotiate    REG_DWORD    0x1',
    '',
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\\5.0',
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\\Cache',
    '',
  ].join('\r\n');
}

const GITHUB = 'https://github.com/cosyncing/cosyncing/releases/download/broker-v0.11.0/cosyncing-app.js';
const MIRROR = 'https://dl.cosyncing.com/broker-v0.11.0/cosyncing-app.js';

describe('reading the Internet Settings key', () => {
  test('disabled', () => {
    expect(parseInternetSettings(regOutput([
      '    ProxyEnable    REG_DWORD    0x0',
      '    ProxyServer    REG_SZ    127.0.0.1:10808',
    ]))).toEqual({ enabled: false, server: '127.0.0.1:10808' });
    expect(parseInternetSettings(regOutput([]))).toEqual({ enabled: false });
  });

  test('host:port with an override list', () => {
    expect(parseInternetSettings(regOutput([
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:10808',
      '    ProxyOverride    REG_SZ    localhost;127.*;10.*;172.16.*;192.168.*;*.local;<local>',
    ]))).toEqual({
      enabled: true,
      server: '127.0.0.1:10808',
      override: 'localhost;127.*;10.*;172.16.*;192.168.*;*.local;<local>',
    });
  });

  test('per-protocol entries', () => {
    const settings = parseInternetSettings(regOutput([
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    http=127.0.0.1:8080;https=127.0.0.1:8443;socks=127.0.0.1:1080',
    ]));
    expect(settings.server).toBe('http=127.0.0.1:8080;https=127.0.0.1:8443;socks=127.0.0.1:1080');
    expect(proxyFromServer(settings.server)).toEqual({ url: 'http://127.0.0.1:8443', display: '127.0.0.1:8443' });
  });

  test('malformed output reads as no system proxy', () => {
    for (const output of [
      '',
      'ERROR: The system was unable to find the specified registry key or value.\r\n',
      regOutput(['    ProxyEnable    REG_SZ    1', '    ProxyServer    REG_SZ    127.0.0.1:10808']),
      regOutput(['    ProxyEnable    REG_DWORD    garbage', '    ProxyServer    REG_SZ    127.0.0.1:10808']),
      regOutput(['ProxyEnable REG_DWORD 0x1']),
    ]) {
      expect(parseInternetSettings(output).enabled).toBe(false);
    }
    // An empty or non-string server is no server.
    expect(parseInternetSettings(regOutput(['    ProxyEnable    REG_DWORD    0x1', '    ProxyServer    REG_SZ    '])))
      .toEqual({ enabled: true });
    expect(parseInternetSettings(regOutput(['    ProxyEnable    REG_DWORD    0x1', '    ProxyServer    REG_DWORD    0x1'])))
      .toEqual({ enabled: true });
  });
});

describe('ProxyServer forms', () => {
  test('one server for everything, with or without a scheme', () => {
    expect(proxyFromServer('127.0.0.1:10808')).toEqual({ url: 'http://127.0.0.1:10808', display: '127.0.0.1:10808' });
    expect(proxyFromServer('http://proxy.corp.example:3128/')).toEqual({ url: 'http://proxy.corp.example:3128', display: 'proxy.corp.example:3128' });
    expect(proxyFromServer('https://127.0.0.1:7890')).toEqual({ url: 'http://127.0.0.1:7890', display: '127.0.0.1:7890' });
    // WinINet's port when none is written.
    expect(proxyFromServer('proxy.corp.example')).toEqual({ url: 'http://proxy.corp.example:80', display: 'proxy.corp.example:80' });
    expect(proxyFromServer('[::1]:8080')).toEqual({ url: 'http://[::1]:8080', display: '[::1]:8080' });
  });

  test('per-protocol entries prefer https=, then http=', () => {
    expect(proxyFromServer('http=127.0.0.1:8080;https=127.0.0.1:8443')?.display).toBe('127.0.0.1:8443');
    expect(proxyFromServer('ftp=127.0.0.1:21;http=127.0.0.1:8080;socks=127.0.0.1:1080')?.display).toBe('127.0.0.1:8080');
  });

  test('SOCKS only, and anything unusable, is not used', () => {
    for (const server of [
      'socks=127.0.0.1:1080', 'socks5://127.0.0.1:1080', 'socks://127.0.0.1:1080', '', '   ',
      '127.0.0.1:99999', 'user:pass@127.0.0.1:8080', 'http=;https=', 'a.example:1;b.example:2', 'not a host:80',
    ]) expect(proxyFromServer(server)).toBeUndefined();
  });
});

describe('bypass lists', () => {
  test('ProxyOverride: wildcards, ports, schemes and <local>', () => {
    const at = (url: string) => new URL(url);
    const list = 'localhost;127.*;203.0.113.*;*.corp.example;dl.cosyncing.*;<local>';
    expect(bypassedByOverride(list, at(MIRROR))).toBe(true);
    expect(bypassedByOverride(list, at('https://build.corp.example/x'))).toBe(true);
    expect(bypassedByOverride(list, at('https://203.0.113.5/x'))).toBe(true);
    expect(bypassedByOverride(list, at('https://intranet/x'))).toBe(true);
    expect(bypassedByOverride(list, at(GITHUB))).toBe(false);
    expect(bypassedByOverride(list, at('https://corp.example/x'))).toBe(false);
    expect(bypassedByOverride('<local>', at(GITHUB))).toBe(false);
    expect(bypassedByOverride('*', at(GITHUB))).toBe(true);
    expect(bypassedByOverride('GitHub.com', at(GITHUB))).toBe(true);
    expect(bypassedByOverride('https://github.com', at(GITHUB))).toBe(true);
    expect(bypassedByOverride('github.com:443', at(GITHUB))).toBe(true);
    expect(bypassedByOverride('github.com:8443', at(GITHUB))).toBe(false);
    expect(bypassedByOverride(' ; ;', at(GITHUB))).toBe(false);
    expect(bypassedByOverride(undefined, at(GITHUB))).toBe(false);
  });

  test('NO_PROXY: domains and their subdomains, *, ports', () => {
    const at = (url: string) => new URL(url);
    expect(bypassedByNoProxy('localhost,127.0.0.1,github.com', at(GITHUB))).toBe(true);
    expect(bypassedByNoProxy('.cosyncing.com', at(MIRROR))).toBe(true);
    expect(bypassedByNoProxy('*.cosyncing.com', at(MIRROR))).toBe(true);
    expect(bypassedByNoProxy('cosyncing.com', at(MIRROR))).toBe(true);
    expect(bypassedByNoProxy('hub.com', at(GITHUB))).toBe(false);
    expect(bypassedByNoProxy('*', at(GITHUB))).toBe(true);
    expect(bypassedByNoProxy('github.com:443', at(GITHUB))).toBe(true);
    expect(bypassedByNoProxy('github.com:80', at(GITHUB))).toBe(false);
    expect(bypassedByNoProxy(' localhost  127.0.0.1 ', at(GITHUB))).toBe(false);
  });
});

describe('choosing the system proxy', () => {
  const enabled: WindowsProxySettings = { enabled: true, server: '127.0.0.1:10808', override: '<local>' };

  test('on Windows with no proxy variable, an enabled system proxy carries release downloads', () => {
    expect(selectSystemProxy({ platform: 'win32', env: {}, settings: enabled, url: GITHUB }))
      .toEqual({ url: 'http://127.0.0.1:10808', display: '127.0.0.1:10808' });
    expect(selectSystemProxy({ platform: 'win32', env: {}, settings: { ...enabled, enabled: false }, url: GITHUB }))
      .toBeUndefined();
    expect(selectSystemProxy({ platform: 'win32', env: {}, settings: undefined, url: GITHUB })).toBeUndefined();
  });

  test('macOS and Linux never use it, and loopback never goes through a proxy', () => {
    for (const platform of ['linux', 'darwin']) {
      expect(selectSystemProxy({ platform, env: {}, settings: enabled, url: GITHUB })).toBeUndefined();
    }
    for (const url of ['http://127.0.0.1:8123/api/health', 'http://localhost:8123/', 'http://[::1]:8123/']) {
      expect(selectSystemProxy({ platform: 'win32', env: {}, settings: enabled, url })).toBeUndefined();
    }
  });

  test('a proxy variable wins, in any case; an empty one does not count; NO_PROXY is honoured', () => {
    for (const env of [{ HTTPS_PROXY: 'http://proxy.example:3128' }, { https_proxy: 'http://proxy.example:3128' },
      { HTTP_PROXY: 'http://proxy.example:3128' }, { http_proxy: 'http://proxy.example:3128' },
      { ALL_PROXY: 'http://proxy.example:3128' }, { all_proxy: 'socks5://proxy.example:1080' }, { Https_Proxy: 'http://proxy.example:3128' }]) {
      expect(selectSystemProxy({ platform: 'win32', env, settings: enabled, url: GITHUB })).toBeUndefined();
    }
    expect(selectSystemProxy({ platform: 'win32', env: { HTTPS_PROXY: '  ' }, settings: enabled, url: GITHUB })?.display)
      .toBe('127.0.0.1:10808');
    expect(selectSystemProxy({ platform: 'win32', env: { NO_PROXY: 'localhost,github.com' }, settings: enabled, url: GITHUB }))
      .toBeUndefined();
    expect(selectSystemProxy({ platform: 'win32', env: { no_proxy: 'github.com' }, settings: enabled, url: GITHUB }))
      .toBeUndefined();
    expect(selectSystemProxy({ platform: 'win32', env: { NO_PROXY: 'github.com' }, settings: enabled, url: MIRROR })?.display)
      .toBe('127.0.0.1:10808');
  });

  test('the fetcher sets Bun\'s proxy option only when the system proxy applies, and reads the key only then', async () => {
    const seen: Array<{ url: string; proxy: unknown }> = [];
    let reads = 0;
    const make = (platform: string, env: Record<string, string>) => createSystemProxyFetch({
      platform, env,
      settings: async () => { reads++; return enabled; },
      fetch: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        seen.push({ url: String(input), proxy: (init as BunFetchRequestInit | undefined)?.proxy });
        return new Response('ok');
      }) as unknown as typeof fetch,
    });
    const windows = make('win32', {});
    await windows(GITHUB, { redirect: 'follow' });
    expect(seen.at(-1)).toEqual({ url: GITHUB, proxy: 'http://127.0.0.1:10808' });
    expect(await windows.systemProxyFor(GITHUB)).toEqual({ url: 'http://127.0.0.1:10808', display: '127.0.0.1:10808' });
    reads = 0;
    await windows('http://127.0.0.1:8123/api/health');
    await make('win32', { HTTPS_PROXY: 'http://proxy.example:3128' })(GITHUB);
    await make('linux', {})(GITHUB);
    expect(seen.slice(-3).map((entry) => entry.proxy)).toEqual([undefined, undefined, undefined]);
    expect(reads).toBe(0);
    // A settings read that fails is no system proxy, never a failed download.
    const failing = createSystemProxyFetch({ platform: 'win32', env: {},
      settings: async () => { throw new Error('reg.exe missing'); },
      fetch: (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
        new Response(String((init as BunFetchRequestInit | undefined)?.proxy))) as unknown as typeof fetch });
    expect(await (await failing(GITHUB)).text()).toBe('undefined');
  });

  test('reg.exe is run by absolute path under SystemRoot, and never on another platform', async () => {
    expect(regExePath({ SystemRoot: 'C:\\Windows' })).toBe('C:\\Windows\\System32\\reg.exe');
    expect(regExePath({ SYSTEMROOT: 'D:\\WINNT' })).toBe('D:\\WINNT\\System32\\reg.exe');
    expect(regExePath({ windir: 'C:\\Windows' })).toBe('C:\\Windows\\System32\\reg.exe');
    expect(regExePath({})).toBe('C:\\Windows\\System32\\reg.exe');
    for (const SystemRoot of ['Windows', '\\\\server\\share\\Windows', 'C:Windows', 'C:\\Win"dows']) {
      expect(regExePath({ SystemRoot })).toBeUndefined();
    }
    if (process.platform !== 'win32') expect(await readWindowsProxySettings()).toBeUndefined();
  });
});
