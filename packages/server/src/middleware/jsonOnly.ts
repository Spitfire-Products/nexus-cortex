/**
 * The acting routes take `application/json` and nothing else. A browser can send a form (`application/x-www-form-urlencoded`,
 * `multipart/form-data`, `text/plain`) cross-site without a preflight, so a body in any other format is refused (415) before
 * a parser sees it. A request with no body (`POST /shutdown`, `POST /sessions/new` with nothing) is left alone.
 */
import type { Request, Response, NextFunction, RequestHandler } from 'express';

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function hasRequestBody(req: Request): boolean {
  if (req.headers['transfer-encoding'] !== undefined) return true;
  const len = Number(req.headers['content-length'] ?? 0);
  return Number.isFinite(len) && len > 0;
}

/** `exemptPaths`: routes with their own body format and credential (the signed PR webhook). */
export function createJsonOnly(exemptPaths: string[] = []): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!BODY_METHODS.has(req.method) || !hasRequestBody(req) || exemptPaths.includes(req.path)) { next(); return; }
    if (!req.is('application/json')) {
      res.status(415).json({ error: { type: 'invalid_request_error', message: 'Content-Type must be application/json' } });
      return;
    }
    next();
  };
}
