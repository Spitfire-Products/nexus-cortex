/**
 * Credential check for every route (mounted before the body parsers and before every router).
 *
 * Who is let in (CORTEX_SERVER_AUTH):
 *   token     every route except the open ones needs `Authorization: Bearer <token>` (or `x-api-key: <token>`).
 *   loopback  (default in release A) as `token`, and a request with no token is ALSO accepted when it plainly comes from a program on
 *             this machine: the TCP peer is loopback, there is NO Origin header, Sec-Fetch-Site is absent / same-origin / none, and
 *             the Host header is a loopback name carrying this server's port. A web page cannot satisfy all of these.
 *   off       no token check at all (the host and origin guards stay). Refused unless the server is bound to loopback.
 *
 * Route classes (classifyRoute):
 *   open              GET / and GET /health, answered to anyone; /health is trimmed to status and version unless the caller is credentialed.
 *   webhook           POST /v1/pr/webhook: its own HMAC signature, no bearer token possible (GitHub cannot send one).
 *   token-only        /shutdown, anything that changes permissions or the approval mode: the bearer token even from this machine.
 *   loopback-or-token every other route.
 */
import { createHash, timingSafeEqual } from 'crypto';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { isLoopbackAddress, isLoopbackHostHeader, type ServerAuthMode } from '@nexus-cortex/core';

export type RouteClass = 'open' | 'webhook' | 'token-only' | 'loopback-or-token';

export const WEBHOOK_PATH = '/v1/pr/webhook';

function normalizePath(p: string): string {
  const collapsed = p.replace(/\/{2,}/g, '/').toLowerCase();
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
}

/** Which kind of route is this? Anything not named here is `loopback-or-token`, so a new route is protected by default. */
export function classifyRoute(method: string, rawPath: string): RouteClass {
  const m = method.toUpperCase();
  const p = normalizePath(rawPath);
  const read = m === 'GET' || m === 'HEAD';
  if (read && (p === '/' || p === '/health')) return 'open';
  if (m === 'POST' && p === WEBHOOK_PATH) return 'webhook';
  if (p === '/shutdown') return 'token-only';
  if (!read && (p === '/permissions' || p.startsWith('/permissions/'))) return 'token-only';
  if (!read && p === '/v1/approval-mode') return 'token-only';
  return 'loopback-or-token';
}

export interface AuthOptions {
  mode: ServerAuthMode;
  /** The token to compare with (read per request, so a port hop can change it). */
  getToken: () => string | undefined;
  /** This server's port, for the Host check. */
  getPort: () => number | undefined;
  /** The TCP peer address. Default: the socket's remote address. Tests inject a stand-in; nothing in a deployment does. */
  getPeerAddress?: (req: Request) => string | undefined;
}

export interface AuthInfo {
  /** True when the caller proved itself (token, a plain local request in loopback mode, or auth is off). */
  credentialed: boolean;
  via: 'token' | 'loopback' | 'off' | 'none';
}

const digest = (s: string) => createHash('sha256').update(s).digest();

/** The credential a request carries: `Authorization: Bearer x`, or `x-api-key: x` (so an Anthropic-style client can use the token as its key). */
export function presentedToken(req: Request): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(auth);
    if (m) return m[1];
  }
  const key = req.headers['x-api-key'];
  if (typeof key === 'string' && key.trim()) return key.trim();
  return undefined;
}

function tokenMatches(presented: string | undefined, expected: string | undefined): boolean {
  if (!presented || !expected) return false;
  // hash both so the comparison is constant-time whatever the lengths
  return timingSafeEqual(digest(presented), digest(expected));
}

/** Does this request plainly come from a program on this machine (and not from a web page)? */
export function looksLocal(req: Request, opts: Pick<AuthOptions, 'getPort' | 'getPeerAddress'>): boolean {
  const peer = opts.getPeerAddress ? opts.getPeerAddress(req) : req.socket?.remoteAddress;
  if (!isLoopbackAddress(peer)) return false;
  if (req.headers.origin !== undefined) return false;
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined) {
    const s = String(site).toLowerCase();
    if (s !== 'same-origin' && s !== 'none') return false;
  }
  const port = opts.getPort() ?? req.socket?.localPort;
  return isLoopbackHostHeader(req.headers.host, port);
}

export function getAuthInfo(res: Response): AuthInfo | undefined {
  return res.locals?.cortexAuth as AuthInfo | undefined;
}

const UNAUTHORIZED = { error: { type: 'authentication_error', message: 'Unauthorized: missing or invalid credential (send Authorization: Bearer <token>)' } };

export function createAuthMiddleware(opts: AuthOptions): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const cls = classifyRoute(req.method, req.path);
    const set = (info: AuthInfo) => { res.locals.cortexAuth = info; };

    if (cls === 'webhook') { set({ credentialed: false, via: 'none' }); next(); return; }
    if (opts.mode === 'off') { set({ credentialed: true, via: 'off' }); next(); return; }

    if (tokenMatches(presentedToken(req), opts.getToken())) { set({ credentialed: true, via: 'token' }); next(); return; }

    if (opts.mode === 'loopback' && cls !== 'token-only' && looksLocal(req, opts)) {
      set({ credentialed: true, via: 'loopback' });
      next();
      return;
    }

    if (cls === 'open') { set({ credentialed: false, via: 'none' }); next(); return; }

    res.setHeader('WWW-Authenticate', 'Bearer');
    res.status(401).json(UNAUTHORIZED);
  };
}
