/**
 * Host and Origin guard: the first thing every request meets, before any body is parsed.
 *
 *  - An `Origin` header that is not in CORTEX_SERVER_CORS_ORIGINS is refused (403). A browser page on another site always sends
 *    one on a form post or a cross-origin fetch; the command line, scripts and the terminal UIs never do. This is what stops a
 *    web page from reaching a server on this machine.
 *  - When the server is bound to loopback, a `Host` header that does not name this machine is refused (421). That is DNS rebinding:
 *    a page on evil.example whose name is made to resolve to 127.0.0.1 sends `Host: evil.example`.
 */
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { isLoopbackBind, isLoopbackHostHeader } from '@nexus-cortex/core';

export interface HostGuardOptions {
  /** The address the server is bound to. */
  host: string;
  /** Exact browser origins allowed (lower-case, no trailing slash). */
  allowedOrigins: string[];
}

export function createHostGuard(opts: HostGuardOptions): RequestHandler {
  const allowed = new Set(opts.allowedOrigins.map((o) => o.toLowerCase()));
  const loopbackBind = isLoopbackBind(opts.host);
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin !== undefined && !allowed.has(String(origin).toLowerCase())) {
      res.status(403).json({ error: { type: 'forbidden', message: 'Origin not allowed' } });
      return;
    }
    // a request with no Host header cannot come from a browser; a Host that names another machine on a loopback bind is rebinding
    if (loopbackBind && req.headers.host !== undefined && !isLoopbackHostHeader(req.headers.host)) {
      res.status(421).json({ error: { type: 'misdirected_request', message: 'Host not allowed: this server answers only to its own loopback name' } });
      return;
    }
    next();
  };
}
