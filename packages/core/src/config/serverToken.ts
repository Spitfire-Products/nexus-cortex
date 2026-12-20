/**
 * The headless server's credential, and the small loopback helpers every surface shares.
 *
 * The HTTP server (packages/server) can run tools as the person who started it, so it must know who is calling. The
 * credential is one shared token:
 *
 *   - CORTEX_SERVER_TOKEN, when set (a hosted container or a person who reaches the server from another machine sets it); otherwise
 *   - a random token kept in a file per port in the harness's global directory (`<~/.cortex>/server-<port>.token`, file mode 0600).
 *     The server creates it when it starts; the command line and the terminal UIs only READ it. A client that reaches the same machine
 *     therefore needs no setting at all.
 *
 * Clients add it to every request with `serverHeaders(url)`. Since the default is `token`, a request without it is refused (401);
 * sending it is harmless when the server does not ask for it (CORTEX_SERVER_AUTH=loopback accepts a plain local request without it).
 *
 * Levers (declared in the master .env): CORTEX_SERVER_HOST (bind address, default 127.0.0.1), CORTEX_SERVER_AUTH (token | loopback | off,
 * default token), CORTEX_SERVER_TOKEN (explicit token), CORTEX_SERVER_CORS_ORIGINS (browser origins allowed to call the server).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

// Deliberately self-contained (node built-ins only): the command line and the terminal UIs load this module to read the token, and
// they must not pull in the settings machinery to do it. The directory is the same one SettingsLoader.getGlobalConfigDir() returns
// (a test keeps the two equal).
function globalDir(): string {
  return path.join(process.env.CORTEX_HOME || os.homedir() || process.cwd(), '.cortex');
}

export const SERVER_TOKEN_ENV = 'CORTEX_SERVER_TOKEN';
export const SERVER_AUTH_ENV = 'CORTEX_SERVER_AUTH';
export const SERVER_HOST_ENV = 'CORTEX_SERVER_HOST';
export const SERVER_CORS_ORIGINS_ENV = 'CORTEX_SERVER_CORS_ORIGINS';

/** An explicit token shorter than this is refused (a guessable credential is worse than none: it looks like protection). */
export const MIN_EXPLICIT_TOKEN_LENGTH = 16;

export type ServerAuthMode = 'token' | 'loopback' | 'off';

/**
 * The bind address when CORTEX_SERVER_HOST is unset: this machine only. (Releases before the default flip bound every interface, 0.0.0.0.)
 * The literal 127.0.0.1, not `localhost`: a name can resolve to ::1 first, and a server bound to IPv4 loopback then refuses the connection.
 */
export const DEFAULT_SERVER_HOST = '127.0.0.1';
/** The auth mode when CORTEX_SERVER_AUTH is unset: every route but the open ones needs the token. (Earlier default: `loopback`.) */
export const DEFAULT_SERVER_AUTH: ServerAuthMode = 'token';

// Clients that are not told a URL use the literal http://127.0.0.1:<port>, never `localhost`: on Node 18 (and any resolver that lists ::1
// first) `localhost` can resolve to ::1, and a server bound to 127.0.0.1 refuses that connection. A URL the user sets (CORTEX_URL, --server,
// a config file) is used exactly as given; `localhost` and `[::1]` still pass every "is this local" check below.

type Env = Record<string, string | undefined>;

/** Parse CORTEX_SERVER_AUTH. A blank value is the default; a value that is not one of the three is reported, never guessed. */
export function parseServerAuthMode(raw: string | undefined): { mode: ServerAuthMode; invalid?: string } {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return { mode: DEFAULT_SERVER_AUTH };
  if (v === 'token' || v === 'loopback' || v === 'off') return { mode: v };
  return { mode: DEFAULT_SERVER_AUTH, invalid: raw };
}

/** The bind address the server uses. */
export function resolveServerHost(env: Env = process.env): string {
  const v = (env[SERVER_HOST_ENV] ?? '').trim();
  return v || DEFAULT_SERVER_HOST;
}

/** The exact browser origins allowed to call the server (comma list). Empty (the default) = none: no CORS headers at all. */
export function parseCorsOrigins(raw: string | undefined): string[] {
  const out: string[] = [];
  for (const part of (raw ?? '').split(',')) {
    const o = part.trim().replace(/\/+$/, '');
    // an exact origin only: scheme://host[:port]. `*`, a path, or a bare name is ignored, never widened.
    if (/^https?:\/\/[^\s/*]+$/i.test(o) && !out.includes(o.toLowerCase())) out.push(o.toLowerCase());
  }
  return out;
}

/** True for a TCP peer address that is this machine: 127.0.0.0/8, ::1, ::ffff:127.x.x.x. */
export function isLoopbackAddress(addr: string | undefined | null): boolean {
  if (!addr) return false;
  let a = String(addr).trim().toLowerCase();
  const zone = a.indexOf('%');
  if (zone !== -1) a = a.slice(0, zone);
  if (a.startsWith('[') && a.endsWith(']')) a = a.slice(1, -1);
  if (a === '::1' || a === '0:0:0:0:0:0:0:1') return true;
  if (a.startsWith('::ffff:')) a = a.slice('::ffff:'.length);
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  return o.every((n) => n >= 0 && n <= 255) && o[0] === 127;
}

/** True when a BIND address (or a host name used to build a URL) keeps the server on this machine. 0.0.0.0 and :: are NOT loopback. */
export function isLoopbackBind(host: string | undefined | null): boolean {
  if (!host) return false;
  const h = host.trim().toLowerCase();
  return h === 'localhost' || isLoopbackAddress(h);
}

/**
 * True for a `Host` header value that names this machine: localhost, 127.x.x.x or [::1], optionally with a port.
 * A DNS name that merely resolves to 127.0.0.1 is NOT a loopback name here (that is the DNS-rebinding trick).
 * With `port` set, the header must carry exactly that port (no port = 80).
 */
export function isLoopbackHostHeader(hostHeader: string | undefined, port?: number): boolean {
  if (!hostHeader) return false;
  const h = hostHeader.trim().toLowerCase();
  let name: string;
  let hostPort: string | undefined;
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    if (end === -1) return false;
    name = h.slice(0, end + 1);
    const rest = h.slice(end + 1);
    if (rest) { if (!rest.startsWith(':')) return false; hostPort = rest.slice(1); }
  } else {
    const idx = h.lastIndexOf(':');
    if (idx === -1) name = h; else { name = h.slice(0, idx); hostPort = h.slice(idx + 1); }
  }
  if (hostPort !== undefined && !/^\d{1,5}$/.test(hostPort)) return false;
  if (!(name === 'localhost' || name === '[::1]' || (/^[\d.]+$/.test(name) && isLoopbackAddress(name)))) return false;
  if (port === undefined) return true;
  return Number(hostPort ?? 80) === port;
}

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{32,}$/;

/** Where the token for a server on `port` lives. */
export function serverTokenPath(port: number | string, dir: string = globalDir()): string {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 0 || p > 65535) throw new Error(`serverTokenPath: not a port: ${String(port)}`);
  return path.join(dir, `server-${p}.token`);
}

function explicitToken(env: Env = process.env): string | undefined {
  const t = (env[SERVER_TOKEN_ENV] ?? '').trim();
  return t || undefined;
}

/** The token a CLIENT should send for `port`: CORTEX_SERVER_TOKEN, else the token file when one exists. Never creates anything. */
export function readServerToken(port: number | string | undefined, env: Env = process.env): string | undefined {
  const e = explicitToken(env);
  if (e) return e;
  if (port === undefined) return undefined;
  try {
    const t = fs.readFileSync(serverTokenPath(port), 'utf8').trim();
    return TOKEN_SHAPE.test(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

function newToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * The token the SERVER uses on `port`. CORTEX_SERVER_TOKEN wins (and must be at least MIN_EXPLICIT_TOKEN_LENGTH characters).
 * Otherwise read the per-port file, creating it (random 32 bytes, base64url, file 0600, directory 0700 when this call has to make it; an existing directory keeps its mode)
 * when it is missing or damaged. Stable across restarts. Throws when no token can be had (unwritable directory).
 */
export function resolveServerToken(port: number | string, env: Env = process.env): string {
  const e = explicitToken(env);
  if (e) {
    if (e.length < MIN_EXPLICIT_TOKEN_LENGTH) {
      throw new Error(`${SERVER_TOKEN_ENV} is shorter than ${MIN_EXPLICIT_TOKEN_LENGTH} characters; use a long random value (for example: openssl rand -base64 32)`);
    }
    return e;
  }
  const file = serverTokenPath(port);
  const dir = path.dirname(file);
  const read = (): string | undefined => {
    try {
      const t = fs.readFileSync(file, 'utf8').trim();
      return TOKEN_SHAPE.test(t) ? t : undefined;
    } catch { return undefined; }
  };
  const existing = read();
  if (existing) {
    // a token file others can read is no credential: tighten it (best effort; a no-op on file systems without modes)
    try { if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, 0o600); } catch { /* keep going */ }
    return existing;
  }
  // A folder this call creates is made owner-only (0700, whatever the umask or file system did with the mode above). A folder that was
  // already there is left exactly as it is (its owner may have chosen the mode and it may hold other files): only the token file is 0600.
  const dirExisted = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!dirExisted) {
    try { fs.chmodSync(dir, 0o700); } catch { /* best effort; a file system without modes */ }
  }
  const token = newToken();
  const tmp = path.join(dir, `.server-${port}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, token + '\n', { mode: 0o600 });
  try {
    try {
      // atomic "create only if absent": two servers starting together agree on the winner's token
      fs.linkSync(tmp, file);
    } catch (err: any) {
      if (err?.code === 'EEXIST') {
        const winner = read();
        if (winner) return winner;
        fs.renameSync(tmp, file); // present but damaged: replace it
        try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
        return token;
      }
      // no hard links on this file system: fall back to a plain move
      fs.renameSync(tmp, file);
    }
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* already moved */ }
  }
  return read() ?? token;
}

/** Where a client's request goes: a port, a port string, or a full URL. */
function targetOf(target: number | string | undefined): { port?: number; local: boolean } {
  if (target === undefined || target === '') {
    const p = Number(process.env.PORT || 4000);
    return { port: Number.isInteger(p) ? p : 4000, local: true };
  }
  if (typeof target === 'number') return { port: target, local: true };
  if (/^\d+$/.test(target)) return { port: Number(target), local: true };
  try {
    const u = new URL(target);
    const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
    return { port, local: isLoopbackBind(u.hostname) };
  } catch {
    return { local: false };
  }
}

/**
 * Headers for a request to the harness server: `base` plus `Authorization: Bearer <token>` when a token is known.
 * `target` is the server's port or its URL. CORTEX_SERVER_TOKEN is always sent; the per-port token FILE is only read for a server
 * on this machine (a file on disk is never sent to another host that happens to use the same port number).
 * A caller's own Authorization header is never replaced. Returns a new object.
 */
export function serverHeaders(target?: number | string, base: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = { ...base };
  if (Object.keys(out).some((k) => k.toLowerCase() === 'authorization')) return out;
  const { port, local } = targetOf(target);
  const token = local ? readServerToken(port) : explicitToken();
  if (token) out.Authorization = `Bearer ${token}`;
  return out;
}

/**
 * `init` for a `fetch` call to the harness server, with the credential added when one is known. With no token it returns `init`
 * untouched (the same object, or undefined), so a server that asks for nothing sees exactly what it always saw.
 */
export function withServerAuth<T extends { headers?: any }>(target: number | string | undefined, init?: T): T | undefined {
  const auth = serverHeaders(target).Authorization;
  if (!auth) return init;
  const headers = new Headers(init?.headers);
  if (!headers.has('authorization')) headers.set('Authorization', auth);
  return { ...(init ?? ({} as T)), headers } as T;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The side servers (the dashboard / view server, the terminal window's websocket): one shared rule for "may this request in?"
// ---------------------------------------------------------------------------------------------------------------------------------

/** Where the side servers bind unless CORTEX_SERVER_HOST says otherwise. They are for a browser on this machine. */
export const DEFAULT_SIDE_SERVER_HOST = '127.0.0.1';

export interface SideServerPolicy {
  /** The bind address. */
  host: string;
  /** Exact browser origins allowed besides the server's own page (CORTEX_SERVER_CORS_ORIGINS). */
  allowedOrigins: string[];
  /** When set, every request must carry it (Authorization: Bearer, x-api-key, or `queryToken` when the caller passes one). */
  token?: string;
}

export interface SideServerRequest {
  host?: string;
  origin?: string;
  authorization?: string;
  apiKey?: string;
  /** Only pass this for a server whose own page is opened with the token in its URL (the terminal window). */
  queryToken?: string;
}

export type SideServerVerdict = { ok: true } | { ok: false; status: 401 | 403 | 421; message: string };

/** The bind address and allowed origins for a side server, from the same levers as the main server (default bind: loopback). */
export function resolveSideServerPolicy(env: Env = process.env, token?: string): SideServerPolicy {
  return {
    host: (env[SERVER_HOST_ENV] ?? '').trim() || DEFAULT_SIDE_SERVER_HOST,
    allowedOrigins: parseCorsOrigins(env[SERVER_CORS_ORIGINS_ENV]),
    token,
  };
}

function constantTimeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Decide whether a request to a side server may proceed. A page on another site is refused (its Origin is neither this server's own
 * nor listed), a rebinding name is refused on a loopback bind, and a token is demanded when the policy carries one.
 */
export function checkSideServerRequest(policy: SideServerPolicy, req: SideServerRequest): SideServerVerdict {
  if (req.origin !== undefined) {
    const o = req.origin.toLowerCase();
    const own = req.host ? [`http://${req.host.toLowerCase()}`, `https://${req.host.toLowerCase()}`] : [];
    if (!policy.allowedOrigins.includes(o) && !own.includes(o)) return { ok: false, status: 403, message: 'Origin not allowed' };
  }
  if (isLoopbackBind(policy.host) && req.host !== undefined && !isLoopbackHostHeader(req.host)) {
    return { ok: false, status: 421, message: 'Host not allowed' };
  }
  if (policy.token) {
    let presented: string | undefined;
    const m = req.authorization ? /^Bearer\s+(\S+)\s*$/i.exec(req.authorization) : null;
    if (m) presented = m[1];
    else if (req.apiKey && req.apiKey.trim()) presented = req.apiKey.trim();
    else if (req.queryToken) presented = req.queryToken;
    if (!presented || !constantTimeEqual(presented, policy.token)) return { ok: false, status: 401, message: 'Unauthorized' };
  }
  return { ok: true };
}
