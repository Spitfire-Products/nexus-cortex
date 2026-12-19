/**
 * CORS middleware.
 *
 * A browser page may call this server only from an origin the person listed in CORTEX_SERVER_CORS_ORIGINS (a comma list of exact
 * origins). With the list empty (the default) the server sends NO CORS headers at all, and the host guard refuses a request that
 * carries any other Origin. Never `*`, never credentials: the caller authenticates with the bearer token.
 */
import cors from 'cors';
import type { RequestHandler } from 'express';

/** A CORS handler for the given exact origins, or null when there are none (no handler = no headers). */
export function createCorsMiddleware(allowedOrigins: string[]): RequestHandler | null {
  if (allowedOrigins.length === 0) return null;
  const allowed = new Set(allowedOrigins.map((o) => o.toLowerCase()));
  return cors({
    origin: (origin, callback) => callback(null, origin !== undefined && allowed.has(origin.toLowerCase()) ? origin : false),
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-api-key', 'anthropic-version', 'anthropic-beta'],
    credentials: false,
    optionsSuccessStatus: 204,
  });
}
