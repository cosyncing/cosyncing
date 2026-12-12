/**
 * The Windows system proxy, for cosyncing's own release downloads.
 *
 * Bun's `fetch` reads `HTTPS_PROXY` and its relatives and nothing else. A Windows proxy client usually sets
 * only the system proxy (Settings → Network & internet → Proxy, which is the per-user WinINet key below),
 * so on a network that needs it every release download went direct and trickled until it was aborted.
 *
 * {@link systemProxyFetch} is the default fetcher of the release code: the manifest, the application, the
 * web client, the desktop client and Bun runtime downloads, the broker's update check and in-app updates,
 * and the desktop updater. It is Bun's `fetch` with the per-request `proxy` option set when ALL of these
 * hold, and otherwise exactly Bun's `fetch`:
 *
 * - the platform is win32;
 * - none of `HTTPS_PROXY`, `HTTP_PROXY` or `ALL_PROXY` is set, in any case (Bun already uses one that is);
 * - `ProxyEnable` is 1 and `ProxyServer` names an HTTP proxy this module can use;
 * - the target is not loopback, and neither `ProxyOverride` nor `NO_PROXY` bypasses it.
 *
 * Nothing else changes: the service environment and the agents the broker starts get no proxy variable from
 * here, macOS and Linux are untouched, and a PAC file (`AutoConfigURL`) is not followed -- the failure hint
 * says to set `HTTPS_PROXY` for that case.
 */
import { win32 } from 'node:path';

export const INTERNET_SETTINGS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

/** `reg.exe query` answers in milliseconds; one that does not is treated as no system proxy. */
const REG_QUERY_TIMEOUT_MS = 5_000;

/** The variables that select a proxy for Bun's `fetch`. Compared without regard to case. */
const PROXY_URL_VARIABLES = new Set(['https_proxy', 'http_proxy', 'all_proxy']);

export interface WindowsProxySettings {
  enabled: boolean;
  server?: string;
  override?: string;
}

export interface SystemProxyRoute {
  /** What Bun's `proxy` option is given: always `http://host:port`. */
  url: string;
  /** How a summary names it: `host:port`. */
  display: string;
}

/** Bun's `fetch`, plus the question a failure report asks: which system proxy, if any, a URL went through. */
export type SystemProxyFetch = typeof fetch & {
  systemProxyFor(url: string): Promise<SystemProxyRoute | undefined>;
};

type Environment = Readonly<Record<string, string | undefined>>;

/**
 * The three values this module reads, from `reg.exe query` output. Anything missing or malformed reads as
 * "no system proxy", which is how cosyncing behaved before it read the key at all.
 */
export function parseInternetSettings(output: string): WindowsProxySettings {
  const values = new Map<string, { type: string; data: string }>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s+(ProxyEnable|ProxyServer|ProxyOverride)\s+(REG_[A-Z_]+)(?:\s+(.*?))?\s*$/.exec(line);
    if (match && !values.has(match[1]!)) values.set(match[1]!, { type: match[2]!, data: match[3] ?? '' });
  }
  const enable = values.get('ProxyEnable');
  const text = (name: string): string | undefined => {
    const value = values.get(name);
    return value && (value.type === 'REG_SZ' || value.type === 'REG_EXPAND_SZ') && value.data ? value.data : undefined;
  };
  const server = text('ProxyServer');
  const override = text('ProxyOverride');
  return {
    enabled: enable?.type === 'REG_DWORD' && Number(enable.data) === 1,
    ...(server ? { server } : {}),
    ...(override ? { override } : {}),
  };
}

/** `host[:port]`, optionally after `http://` or `https://`, as an HTTP proxy route. WinINet's default port is 80. */
function proxyEndpoint(value: string | undefined): SystemProxyRoute | undefined {
  let text = value?.trim();
  if (!text) return undefined;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(text);
  if (scheme) {
    // A SOCKS server cannot be used: Bun's `proxy` option takes HTTP(S) proxy URLs only.
    if (!['http', 'https'].includes(scheme[1]!.toLowerCase())) return undefined;
    text = text.slice(scheme[0].length);
  }
  text = text.replace(/\/+$/, '');
  const match = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)(?::(\d{1,5}))?$/.exec(text);
  if (!match) return undefined;
  const port = match[2] === undefined ? 80 : Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  const display = `${match[1]!.toLowerCase()}:${port}`;
  return { url: `http://${display}`, display };
}

/**
 * `ProxyServer` as the proxy for an https download:
 * - `host:port` or `scheme://host:port`: one proxy for everything, used as `http://host:port`;
 * - `http=h:p;https=h:p;socks=h:p`: the `https=` entry, else the `http=` one;
 * - SOCKS only, or anything else: none.
 */
export function proxyFromServer(server: string | undefined): SystemProxyRoute | undefined {
  const text = server?.trim();
  if (!text) return undefined;
  if (!text.includes('=')) {
    const servers = text.split(';').filter((part) => part.trim());
    return servers.length === 1 ? proxyEndpoint(servers[0]) : undefined;
  }
  const entries = new Map<string, string>();
  for (const part of text.split(';')) {
    const match = /^\s*([A-Za-z]+)\s*=\s*(\S+)\s*$/.exec(part);
    if (match && !entries.has(match[1]!.toLowerCase())) entries.set(match[1]!.toLowerCase(), match[2]!);
  }
  return proxyEndpoint(entries.get('https')) ?? proxyEndpoint(entries.get('http'));
}

const targetHost = (target: URL): string => target.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
const targetPort = (target: URL): number =>
  target.port ? Number(target.port) : target.protocol === 'https:' ? 443 : target.protocol === 'http:' ? 80 : 0;

function loopbackHost(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost') || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
    || host === '::1' || host === '0:0:0:0:0:0:0:1';
}

/** True for a URL that never goes through a proxy: loopback, or not a URL at all. */
function directUrl(url: string): boolean {
  try {
    const target = new URL(url);
    return (target.protocol !== 'https:' && target.protocol !== 'http:') || loopbackHost(targetHost(target));
  } catch {
    return true;
  }
}

/**
 * Whether `ProxyOverride` sends `target` direct: `;`-separated entries, `*` matching any run of characters,
 * an optional `scheme://` prefix and `:port`, and `<local>` for a host name without a dot.
 */
export function bypassedByOverride(override: string | undefined, target: URL): boolean {
  if (!override) return false;
  const host = targetHost(target);
  const port = targetPort(target);
  for (const raw of override.split(';')) {
    let entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '<local>') {
      if (!host.includes('.') && !host.includes(':')) return true;
      continue;
    }
    entry = entry.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    let entryPort: string | undefined;
    const bracketed = /^\[([^\]]+)\](?::(\d+|\*))?$/.exec(entry);
    const withPort = bracketed ? undefined : /^([^:]+):(\d+|\*)$/.exec(entry);
    if (bracketed) { entry = bracketed[1]!; entryPort = bracketed[2]; }
    else if (withPort) { entry = withPort[1]!; entryPort = withPort[2]; }
    if (entryPort !== undefined && entryPort !== '*' && Number(entryPort) !== port) continue;
    const pattern = new RegExp(`^${entry.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    if (pattern.test(host)) return true;
  }
  return false;
}

/**
 * Whether `NO_PROXY` sends `target` direct: comma- or space-separated entries, `*` for everything, and a
 * domain (`example.com`, `.example.com` or `*.example.com`) for itself and every host below it, with an
 * optional `:port`.
 */
export function bypassedByNoProxy(list: string | undefined, target: URL): boolean {
  if (!list) return false;
  const host = targetHost(target);
  const port = targetPort(target);
  for (const raw of list.split(/[\s,]+/)) {
    let entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    let entryPort: string | undefined;
    const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
    const withPort = bracketed ? undefined : /^([^:]+):(\d+)$/.exec(entry);
    if (bracketed) { entry = bracketed[1]!; entryPort = bracketed[2]; }
    else if (withPort) { entry = withPort[1]!; entryPort = withPort[2]; }
    if (entryPort !== undefined && Number(entryPort) !== port) continue;
    entry = entry.replace(/^\*?\./, '');
    if (entry && (host === entry || host.endsWith(`.${entry}`))) return true;
  }
  return false;
}

/** True when any proxy-selecting variable is set, whatever its case. Bun's `fetch` uses that one. */
export function proxyEnvironmentSet(env: Environment): boolean {
  return Object.entries(env).some(([name, value]) => PROXY_URL_VARIABLES.has(name.toLowerCase()) && !!value?.trim());
}

/** Every `NO_PROXY` list, whatever its case: a host either one names goes direct. */
function noProxyList(env: Environment): string {
  return Object.entries(env)
    .filter(([name, value]) => name.toLowerCase() === 'no_proxy' && !!value?.trim())
    .map(([, value]) => value!.trim())
    .join(',');
}

/** The system proxy a request to `url` should go through, or undefined to leave it to Bun as before. */
export function selectSystemProxy(options: {
  platform: string;
  env: Environment;
  settings: WindowsProxySettings | undefined;
  url: string;
}): SystemProxyRoute | undefined {
  if (options.platform !== 'win32' || proxyEnvironmentSet(options.env) || directUrl(options.url)) return undefined;
  if (!options.settings?.enabled) return undefined;
  const route = proxyFromServer(options.settings.server);
  if (!route) return undefined;
  const target = new URL(options.url);
  if (bypassedByOverride(options.settings.override, target)) return undefined;
  if (bypassedByNoProxy(noProxyList(options.env), target)) return undefined;
  return route;
}

/**
 * `%SystemRoot%\System32\reg.exe`, by absolute path so nothing on PATH can stand in for it. A SystemRoot that
 * is not a local absolute path is refused rather than guessed around.
 */
export function regExePath(env: Environment): string | undefined {
  const named = (wanted: string): string | undefined =>
    Object.entries(env).find(([name, value]) => name.toLowerCase() === wanted && !!value?.trim())?.[1]?.trim();
  const root = named('systemroot') ?? named('windir') ?? 'C:\\Windows';
  if (!win32.isAbsolute(root) || /^[\\/]{2}/.test(root) || !/^[A-Za-z]:/.test(root) || /["\0\r\n]/.test(root)) {
    return undefined;
  }
  return win32.join(root, 'System32', 'reg.exe');
}

async function queryInternetSettings(): Promise<WindowsProxySettings | undefined> {
  if (process.platform !== 'win32') return undefined;
  const reg = regExePath(process.env);
  if (!reg) return undefined;
  const child = Bun.spawn([reg, 'query', INTERNET_SETTINGS_KEY], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', windowsHide: true,
  });
  const timer = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } }, REG_QUERY_TIMEOUT_MS);
  try {
    const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return exitCode === 0 ? parseInternetSettings(output) : undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How long one reading stands. `cosy update` reads once; the broker service runs for days, and a proxy
 * client switched on later must reach its update check without a restart.
 */
const SETTINGS_CACHE_MS = 60_000;
let cachedSettings: { at: number; value: Promise<WindowsProxySettings | undefined> } | undefined;

/** The current user's WinINet proxy settings, re-read at most once a minute. Any failure is "no system proxy". */
export function readWindowsProxySettings(now: () => number = Date.now): Promise<WindowsProxySettings | undefined> {
  const at = now();
  if (!cachedSettings || at - cachedSettings.at >= SETTINGS_CACHE_MS || at < cachedSettings.at) {
    cachedSettings = { at, value: queryInternetSettings().catch(() => undefined) };
  }
  return cachedSettings.value;
}

function requestUrl(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

/** The fetcher {@link systemProxyFetch} is; every seam injectable so tests never read a registry. */
export function createSystemProxyFetch(options: {
  platform?: string;
  env?: Environment;
  settings?: () => Promise<WindowsProxySettings | undefined>;
  fetch?: typeof fetch;
} = {}): SystemProxyFetch {
  const systemProxyFor = async (url: string): Promise<SystemProxyRoute | undefined> => {
    const platform = options.platform ?? process.platform;
    const env = options.env ?? process.env;
    // The registry is read only when its answer could matter.
    if (platform !== 'win32' || proxyEnvironmentSet(env) || directUrl(url)) return undefined;
    const settings = await (options.settings ?? readWindowsProxySettings)();
    return selectSystemProxy({ platform, env, settings, url });
  };
  const fetcher = async (input: string | URL | Request, init?: BunFetchRequestInit): Promise<Response> => {
    const base = options.fetch ?? fetch;
    let route: SystemProxyRoute | undefined;
    try { route = await systemProxyFor(requestUrl(input)); } catch { route = undefined; }
    return route ? base(input, { ...init, proxy: route.url }) : base(input, init);
  };
  return Object.assign(fetcher, { systemProxyFor }) as unknown as SystemProxyFetch;
}

/** The default fetcher for every release download. Identical to Bun's `fetch` off Windows. */
export const systemProxyFetch: SystemProxyFetch = createSystemProxyFetch();
