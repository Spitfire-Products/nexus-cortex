/**
 * A test app wired the way index.ts wires the server: the security chain (host guard, CORS, credential, JSON-only) first, then the JSON
 * parser, then the REAL health and PR-webhook routers, then a stub that stands in for every other route (it records that it was reached).
 * Nothing here listens on anything: supertest binds 127.0.0.1 on an ephemeral port per request and closes it.
 */
import express from 'express';
import { installSecurity, type SecurityConfig } from '../../middleware/security.js';
import { healthRouter } from '../../routes/health.js';
import { prRouter } from '../../routes/pr.js';

export const TEST_TOKEN = 'test-token-' + 'x'.repeat(30);

export interface SecureAppOptions {
  host?: string;
  mode?: SecurityConfig['mode'];
  corsOrigins?: string[];
  token?: string | undefined;
  /** The peer address the auth middleware sees. Default: a loopback address. A test changes it with `setPeer(...)`. */
  peer?: string;
  /** Mount the real health router in full (/health/config too). Default: only GET /health is real, the rest is the stub. */
  realHealth?: boolean;
}

export function makeSecureApp(opts: SecureAppOptions = {}) {
  const app = express();
  let peer = opts.peer ?? '127.0.0.1';
  const reached: Array<{ method: string; path: string; body: unknown }> = [];

  installSecurity(app, {
    config: { host: opts.host ?? '127.0.0.1', mode: opts.mode ?? 'loopback', corsOrigins: opts.corsOrigins ?? [] },
    getToken: () => ('token' in opts ? opts.token : TEST_TOKEN),
    getPort: () => undefined,                 // use the socket's own local port (supertest picks an ephemeral one)
    getPeerAddress: () => peer,               // the test stand-in for the TCP peer: no non-loopback address is ever bound
  });

  app.use(express.json({ limit: '1mb', verify: (req: any, _res, buf) => { req.rawBody = buf; } }));
  app.get('/', (_req, res) => res.redirect('/health'));
  // the real routers answer only the paths a test is about; every other path falls through to the stub
  app.use((req, res, next) => (opts.realHealth || req.path === '/health' ? healthRouter(req, res, next) : next()));
  app.use((req, res, next) => (req.path === '/v1/pr/webhook' ? prRouter(req, res, next) : next()));
  app.use((req, res) => {
    reached.push({ method: req.method, path: req.path, body: req.body });
    res.json({ reached: true });
  });

  return { app, reached, setPeer: (p: string) => { peer = p; } };
}

/** Every route of the server, from the route table in the assessment (method, path). */
export const ROUTES: Array<[string, string]> = [
  ['POST', '/v1/messages'], ['POST', '/v1/pr/review'], ['POST', '/v1/pr/create'], ['GET', '/v1/pr/list'],
  ['POST', '/sessions/new'], ['GET', '/sessions'], ['GET', '/sessions/abc'], ['GET', '/sessions/abc/messages'], ['GET', '/sessions/abc/export'],
  ['DELETE', '/sessions/abc'], ['GET', '/sessions/abc/checkpoints'], ['GET', '/sessions/abc/stats'], ['GET', '/sessions/abc/context'],
  ['GET', '/sessions/abc/cache/metrics'], ['GET', '/sessions/abc/compaction/boundaries'],
  ['POST', '/sessions/current/end'], ['POST', '/sessions/abc/load'], ['POST', '/sessions/abc/resume'], ['POST', '/sessions/abc/model'], ['POST', '/sessions/abc/compaction'],
  ['GET', '/config'], ['GET', '/config/keys'], ['GET', '/config/DEBUG'], ['PUT', '/config/DEBUG'],
  ['GET', '/health/config'], ['GET', '/models'], ['GET', '/tools'], ['GET', '/tools/Bash'],
  ['GET', '/v1/approval-mode'],
  ['GET', '/permissions/policies'], ['GET', '/permissions/audit/statistics'], ['GET', '/permissions/audit/abc'], ['GET', '/permissions/denied'],
  ['GET', '/mcp/servers'], ['GET', '/mcp/servers/x'], ['GET', '/mcp/servers/x/tools'], ['GET', '/mcp/tools'], ['GET', '/mcp/status'],
  ['POST', '/mcp/servers/x/connect'], ['POST', '/mcp/servers/x/disconnect'],
  ['GET', '/middleware/config'], ['GET', '/middleware/x/status'], ['POST', '/middleware/x/enable'], ['POST', '/middleware/x/disable'],
  ['GET', '/system-messages'], ['GET', '/system-messages/x'], ['POST', '/system-messages/reload'], ['POST', '/system-messages'], ['PUT', '/system-messages/x'], ['DELETE', '/system-messages/x'],
];

/** Routes that need the token even from this machine. */
export const TOKEN_ONLY: Array<[string, string]> = [
  ['POST', '/shutdown'],
  ['POST', '/permissions/tool/Bash'], ['DELETE', '/permissions/tool/Bash'], ['DELETE', '/permissions/policies/x'], ['POST', '/permissions/policies'],
  ['POST', '/v1/approval-mode'],
];
