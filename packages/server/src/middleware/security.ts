/**
 * The server's security settings and the order they are mounted in.
 *
 * Order (everything before the body parsers, so a refused request is never parsed):
 *   1. host guard    Origin not allowed -> 403; Host not a loopback name on a loopback bind -> 421
 *   2. CORS          only for the exact origins in CORTEX_SERVER_CORS_ORIGINS (none by default: no headers)
 *   3. credential    token / loopback / off  (middleware/auth.ts)
 *   4. JSON only     a request body must be application/json (415)
 * then express.json in index.ts, then the routers.
 */
import type { Application, Request } from 'express';
import {
  DEFAULT_SERVER_HOST, SERVER_AUTH_ENV, SERVER_HOST_ENV, SERVER_CORS_ORIGINS_ENV,
  parseServerAuthMode, parseCorsOrigins, isLoopbackBind, type ServerAuthMode,
} from '@nexus-cortex/core';
import { createHostGuard } from './hostGuard.js';
import { createCorsMiddleware } from './cors.js';
import { createAuthMiddleware, WEBHOOK_PATH } from './auth.js';
import { createJsonOnly } from './jsonOnly.js';

export interface SecurityConfig {
  /** Bind address. */
  host: string;
  mode: ServerAuthMode;
  /** An unusable CORTEX_SERVER_AUTH value, kept so start() can refuse it. */
  invalidMode?: string;
  corsOrigins: string[];
}

/** Read the four levers. `overrides` lets an embedding program (and a test) set them without touching the environment. */
export function resolveSecurityConfig(
  env: Record<string, string | undefined> = process.env,
  overrides: Partial<Pick<SecurityConfig, 'host' | 'mode' | 'corsOrigins'>> = {},
): SecurityConfig {
  const parsed = parseServerAuthMode(env[SERVER_AUTH_ENV]);
  return {
    host: overrides.host ?? ((env[SERVER_HOST_ENV] ?? '').trim() || DEFAULT_SERVER_HOST),
    mode: overrides.mode ?? parsed.mode,
    invalidMode: overrides.mode ? undefined : parsed.invalid,
    corsOrigins: overrides.corsOrigins ?? parseCorsOrigins(env[SERVER_CORS_ORIGINS_ENV]),
  };
}

export interface BindPolicyInput {
  host: string;
  mode: ServerAuthMode;
  invalidMode?: string;
  /** Can a token be had (explicit, or a token file that can be read or created)? */
  tokenAvailable: boolean;
}

/** The refusals: returns the reason the server must not start, or null. Pure, so it can be tested without binding anything. */
export function bindPolicyViolation(i: BindPolicyInput): string | null {
  if (i.invalidMode !== undefined) return `${SERVER_AUTH_ENV}="${i.invalidMode}" is not one of: token, loopback, off`;
  const loopback = isLoopbackBind(i.host);
  if (i.mode === 'off' && !loopback) {
    return `${SERVER_AUTH_ENV}=off with ${SERVER_HOST_ENV}=${i.host}: refusing to start. With no credential the server may only be bound to loopback (127.0.0.1 or ::1)`;
  }
  if (i.mode !== 'off' && !i.tokenAvailable && (!loopback || i.mode === 'token')) {
    return `no server token available (set CORTEX_SERVER_TOKEN, or make the global .cortex directory writable): refusing to start ${loopback ? `with ${SERVER_AUTH_ENV}=token` : `bound to ${i.host}`}`;
  }
  return null;
}

export interface SecurityRuntime {
  config: SecurityConfig;
  getToken: () => string | undefined;
  getPort: () => number | undefined;
  getPeerAddress?: (req: Request) => string | undefined;
}

/** Mount the guards, in order, on `app`. Call before `app.use(express.json(...))`. */
export function installSecurity(app: Application, rt: SecurityRuntime): void {
  const { config } = rt;
  app.use(createHostGuard({ host: config.host, allowedOrigins: config.corsOrigins }));
  const corsHandler = createCorsMiddleware(config.corsOrigins);
  if (corsHandler) app.use(corsHandler);
  app.use(createAuthMiddleware({ mode: config.mode, getToken: rt.getToken, getPort: rt.getPort, getPeerAddress: rt.getPeerAddress }));
  app.use(createJsonOnly([WEBHOOK_PATH]));
}
