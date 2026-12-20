/**
 * Credential check (middleware/auth.ts): in `token` mode every route but the open ones needs the bearer token; in `loopback` mode a plain
 * request from this machine is let in without it; `off` checks nothing. The app is the real security chain + the real health router +
 * a stub for the other routes (helpers/securityApp.ts); the peer address is a test stand-in, nothing non-loopback is ever bound.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createHmac } from 'crypto';
import request from 'supertest';
import { classifyRoute } from '../middleware/auth.js';
import { makeSecureApp, ROUTES, TOKEN_ONLY, TEST_TOKEN } from './helpers/securityApp.js';
import { resolveSecurityConfig } from '../middleware/security.js';

const send = (app: any, method: string, path: string) => {
  const r = (request(app) as any)[method.toLowerCase()](path);
  return ['POST', 'PUT', 'DELETE'].includes(method) ? r.set('Content-Type', 'application/json').send('{"x":1}') : r;
};

describe('classifyRoute', () => {
  it('names the open, webhook and token-only routes; everything else is loopback-or-token (so a new route is protected by default)', () => {
    expect(classifyRoute('GET', '/health')).toBe('open');
    expect(classifyRoute('HEAD', '/health/')).toBe('open');
    expect(classifyRoute('GET', '/HEALTH')).toBe('open');
    expect(classifyRoute('GET', '/')).toBe('open');
    expect(classifyRoute('GET', '/health/config')).toBe('loopback-or-token');
    expect(classifyRoute('POST', '/v1/pr/webhook')).toBe('webhook');
    expect(classifyRoute('GET', '/v1/pr/webhook')).toBe('loopback-or-token');
    expect(classifyRoute('POST', '/shutdown')).toBe('token-only');
    expect(classifyRoute('POST', '//Shutdown/')).toBe('token-only');
    expect(classifyRoute('POST', '/permissions/tool/Bash')).toBe('token-only');
    expect(classifyRoute('GET', '/permissions/policies')).toBe('loopback-or-token');
    expect(classifyRoute('POST', '/v1/approval-mode')).toBe('token-only');
    expect(classifyRoute('GET', '/v1/approval-mode')).toBe('loopback-or-token');
    expect(classifyRoute('POST', '/v1/messages')).toBe('loopback-or-token');
    expect(classifyRoute('POST', '/some/new/route')).toBe('loopback-or-token');
  });
});

describe('token mode', () => {
  it.each([...ROUTES, ...TOKEN_ONLY])('%s %s: 401 without a token, one identical body', async (method, path) => {
    const { app, reached } = makeSecureApp({ mode: 'token' });
    const res = await send(app, method, path);
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
    expect(res.body.error.type).toBe('authentication_error');
    expect(reached).toHaveLength(0);
    // the same body whatever the reason: no token, a wrong token
    const wrong = await send(app, method, path).set('Authorization', 'Bearer nope');
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual(res.body);
  });

  it.each([...ROUTES, ...TOKEN_ONLY])('%s %s: reaches the route with the token (Bearer, or x-api-key)', async (method, path) => {
    const { app, reached } = makeSecureApp({ mode: 'token' });
    const a = await send(app, method, path).set('Authorization', `Bearer ${TEST_TOKEN}`);
    expect(a.status).toBe(200);
    expect(a.body).toEqual({ reached: true });
    const b = await send(app, method, path).set('x-api-key', TEST_TOKEN);
    expect(b.status).toBe(200);
    expect(reached).toHaveLength(2);
  });

  it('a token that differs in length or in one character is refused; so is a token on a server that has none', async () => {
    const { app } = makeSecureApp({ mode: 'token' });
    for (const t of [TEST_TOKEN + 'x', TEST_TOKEN.slice(0, -1), TEST_TOKEN.slice(0, -1) + 'y', '']) {
      expect((await request(app).get('/models').set('Authorization', `Bearer ${t}`)).status).toBe(401);
    }
    const none = makeSecureApp({ mode: 'token', token: undefined }).app;
    expect((await request(none).get('/models').set('Authorization', `Bearer ${TEST_TOKEN}`)).status).toBe(401);
  });

  it('an Authorization scheme other than Bearer is not a credential', async () => {
    const { app } = makeSecureApp({ mode: 'token' });
    expect((await request(app).get('/models').set('Authorization', `Basic ${TEST_TOKEN}`)).status).toBe(401);
  });

  it('/health is open but trimmed to status and version without a credential, in full with one', async () => {
    const { app } = makeSecureApp({ mode: 'token' });
    const bare = await request(app).get('/health');
    expect(bare.status).toBe(200);
    expect(bare.body).toEqual({ status: 'healthy', server: { name: 'Nexus Cortex', version: expect.any(String) } });
    for (const leak of ['projectPath', 'nodeVersion', 'models', 'environment', 'hasAnthropicKey']) expect(JSON.stringify(bare.body)).not.toContain(leak);
    // an HTML-asking browser gets the same trimmed JSON
    expect((await request(app).get('/health').set('Accept', 'text/html')).body.server.projectPath).toBeUndefined();

    const full = await request(app).get('/health').set('Authorization', `Bearer ${TEST_TOKEN}`);
    expect(full.body.server).toMatchObject({ name: 'Nexus Cortex', version: bare.body.server.version, projectPath: expect.any(String), nodeVersion: expect.any(String) });
    expect(full.body.environment).toBeDefined();
  });

  it('GET / stays open (it redirects to /health)', async () => {
    const { app } = makeSecureApp({ mode: 'token' });
    const res = await request(app).get('/');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/health');
  });

  it('/health/config is behind the credential and its JSON shape is unchanged', async () => {
    const { app } = makeSecureApp({ mode: 'token', realHealth: true });
    expect((await request(app).get('/health/config')).status).toBe(401);
    const ok = await request(app).get('/health/config').set('Authorization', `Bearer ${TEST_TOKEN}`);
    expect(ok.status).toBe(200);
    expect(Object.keys(ok.body).sort()).toEqual(['featuresHash', 'generatedAt', 'groups']);
    expect(Array.isArray(ok.body.groups)).toBe(true);
  });
});

describe('the PR webhook decides by its own HMAC only', () => {
  const secret = 'webhook-secret-for-the-test';
  const body = JSON.stringify({ action: 'opened', number: 7, repository: { full_name: 'me/app' } });
  const sign = (b: string) => 'sha256=' + createHmac('sha256', secret).update(Buffer.from(b)).digest('hex');

  afterEach(() => { delete process.env.GITHUB_WEBHOOK_SECRET; });

  it('is reachable without the bearer token and is refused by the HMAC, not by the credential check', async () => {
    process.env.GITHUB_WEBHOOK_SECRET = secret;
    const { app, reached } = makeSecureApp({ mode: 'token' });
    const bad = await request(app).post('/v1/pr/webhook').set('Content-Type', 'application/json').set('X-GitHub-Event', 'pull_request').set('X-Hub-Signature-256', 'sha256=00').send(body);
    expect(bad.status).toBe(401);
    expect(bad.body.status).toBe('unauthorized');           // the webhook's own refusal, not the authentication_error body
    const good = await request(app).post('/v1/pr/webhook').set('Content-Type', 'application/json').set('X-GitHub-Event', 'pull_request').set('X-Hub-Signature-256', sign(body)).send(body);
    expect(good.status).toBe(202);
    expect(reached).toHaveLength(0);
  });

  it('without the secret configured it answers "disabled" (its own 401), still not the bearer check', async () => {
    const { app } = makeSecureApp({ mode: 'token' });
    const res = await request(app).post('/v1/pr/webhook').set('Content-Type', 'application/json').send(body);
    expect(res.status).toBe(401);
    expect(res.body.status).toBe('disabled');
  });

  it('is still subject to the Origin guard (a web page cannot post to it)', async () => {
    process.env.GITHUB_WEBHOOK_SECRET = secret;
    const { app } = makeSecureApp({ mode: 'token' });
    const res = await request(app).post('/v1/pr/webhook').set('Origin', 'https://evil.example').set('Content-Type', 'application/json').set('X-Hub-Signature-256', sign(body)).send(body);
    expect(res.status).toBe(403);
  });
});

describe('loopback mode (CORTEX_SERVER_AUTH=loopback: the earlier default, now a choice)', () => {
  it.each(ROUTES)('%s %s: a plain request from this machine needs no token', async (method, path) => {
    const { app, reached } = makeSecureApp({ mode: 'loopback' });
    const res = await send(app, method, path);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ reached: true });
    expect(reached).toHaveLength(1);
  });

  it('a loopback request with no Origin and a loopback Host reaches /v1/messages without a token (the local command line keeps working)', async () => {
    const { app, reached } = makeSecureApp({ mode: 'loopback' });
    const res = await request(app).post('/v1/messages').set('Content-Type', 'application/json').send('{"model":"m","messages":[{"role":"user","content":"hi"}]}');
    expect(res.status).toBe(200);
    expect(reached).toHaveLength(1);
  });

  it('...and the same request is refused with Origin: https://evil.example (403, before anything else)', async () => {
    const { app, reached } = makeSecureApp({ mode: 'loopback' });
    const res = await request(app).post('/v1/messages').set('Origin', 'https://evil.example').set('Content-Type', 'application/json').send('{"messages":[]}');
    expect(res.status).toBe(403);
    expect(reached).toHaveLength(0);
  });

  it('...with Sec-Fetch-Site: cross-site (or same-site) it needs the token', async () => {
    const { app, reached } = makeSecureApp({ mode: 'loopback' });
    for (const site of ['cross-site', 'same-site']) {
      const res = await request(app).post('/v1/messages').set('Sec-Fetch-Site', site).set('Content-Type', 'application/json').send('{"messages":[]}');
      expect(res.status, site).toBe(401);
    }
    for (const site of ['same-origin', 'none']) {
      const res = await request(app).post('/v1/messages').set('Sec-Fetch-Site', site).set('Content-Type', 'application/json').send('{"messages":[]}');
      expect(res.status, site).toBe(200);
    }
    expect(reached).toHaveLength(2);
    const withToken = await request(app).post('/v1/messages').set('Sec-Fetch-Site', 'cross-site').set('Authorization', `Bearer ${TEST_TOKEN}`).set('Content-Type', 'application/json').send('{"messages":[]}');
    expect(withToken.status).toBe(200);
  });

  it('...with Host: evil.example it is refused: 421 on a loopback bind (rebinding), 401 on a wide bind', async () => {
    const loop = makeSecureApp({ mode: 'loopback', host: '127.0.0.1' });
    const a = await request(loop.app).post('/v1/messages').set('Host', 'evil.example').set('Content-Type', 'application/json').send('{"messages":[]}');
    expect(a.status).toBe(421);
    const wide = makeSecureApp({ mode: 'loopback', host: '0.0.0.0' });
    const b = await request(wide.app).post('/v1/messages').set('Host', 'evil.example').set('Content-Type', 'application/json').send('{"messages":[]}');
    expect(b.status).toBe(401);
    const c = await request(wide.app).post('/v1/messages').set('Host', 'evil.example').set('Authorization', `Bearer ${TEST_TOKEN}`).set('Content-Type', 'application/json').send('{"messages":[]}');
    expect(c.status).toBe(200);
    expect(loop.reached.concat(wide.reached)).toHaveLength(1);
  });

  it('...with a loopback name but the wrong port it needs the token', async () => {
    const { app } = makeSecureApp({ mode: 'loopback' });
    const res = await request(app).get('/models').set('Host', 'localhost:1');
    expect(res.status).toBe(401);
  });

  it.each(['10.0.0.5', '192.168.1.20', '::ffff:10.1.2.3', '2001:db8::1', undefined as any])('a peer that is not loopback (%s) needs the token', async (peer) => {
    const { app, setPeer, reached } = makeSecureApp({ mode: 'loopback' });
    setPeer(peer);
    expect((await request(app).post('/v1/messages').set('Content-Type', 'application/json').send('{"messages":[]}')).status).toBe(401);
    expect((await request(app).get('/health/config')).status).toBe(401);
    expect(reached).toHaveLength(0);
    const ok = await request(app).get('/health/config').set('Authorization', `Bearer ${TEST_TOKEN}`);
    expect(ok.status).toBe(200);
  });

  it('IPv4-mapped and IPv6 loopback peers count as loopback', async () => {
    const { app, setPeer } = makeSecureApp({ mode: 'loopback' });
    for (const peer of ['127.0.0.1', '127.4.5.6', '::1', '::ffff:127.0.0.1']) {
      setPeer(peer);
      expect((await request(app).get('/models')).status, peer).toBe(200);
    }
  });

  it.each(TOKEN_ONLY)('%s %s needs the token even from this machine', async (method, path) => {
    const { app, reached } = makeSecureApp({ mode: 'loopback' });
    const bare = await send(app, method, path);
    expect(bare.status).toBe(401);
    expect(reached).toHaveLength(0);
    const ok = await send(app, method, path).set('Authorization', `Bearer ${TEST_TOKEN}`);
    expect(ok.status).toBe(200);
  });

  it('/health from a non-loopback peer is trimmed; from this machine it is in full', async () => {
    const { app, setPeer } = makeSecureApp({ mode: 'loopback' });
    const local = await request(app).get('/health');
    expect(local.body.server.projectPath).toEqual(expect.any(String));
    setPeer('10.0.0.5');
    const remote = await request(app).get('/health');
    expect(remote.status).toBe(200);
    expect(remote.body).toEqual({ status: 'healthy', server: { name: 'Nexus Cortex', version: expect.any(String) } });
  });

  it('/health from this machine WITH an Origin (a web page) is trimmed too, and a request with a stray Authorization is still decided on its merits', async () => {
    // a different origin is refused outright by the guard before the route; list it to see the credential rule alone
    const { app } = makeSecureApp({ mode: 'loopback', corsOrigins: ['https://page.example'] });
    const res = await request(app).get('/health').set('Origin', 'https://page.example');
    expect(res.status).toBe(200);
    expect(res.body.server.projectPath).toBeUndefined();
    const full = await request(app).get('/health').set('Origin', 'https://page.example').set('Authorization', `Bearer ${TEST_TOKEN}`);
    expect(full.body.server.projectPath).toEqual(expect.any(String));
  });
});

describe('off mode', () => {
  it('checks no credential (the host and origin guards stay)', async () => {
    const { app, setPeer, reached } = makeSecureApp({ mode: 'off' });
    setPeer('10.0.0.5');
    expect((await send(app, 'POST', '/shutdown')).status).toBe(200);
    expect((await send(app, 'POST', '/v1/messages')).status).toBe(200);
    expect(reached).toHaveLength(2);
    expect((await request(app).post('/v1/messages').set('Origin', 'https://evil.example').set('Content-Type', 'application/json').send('{}')).status).toBe(403);
    expect((await request(app).get('/models').set('Host', 'evil.example')).status).toBe(421);
  });
});

describe('the configuration a user who sets nothing gets (token), against the one CORTEX_SERVER_AUTH=loopback gives', () => {
  const byDefault = () => { const c = resolveSecurityConfig({}); return makeSecureApp({ host: c.host, mode: c.mode }); };
  const byLoopback = () => { const c = resolveSecurityConfig({ CORTEX_SERVER_AUTH: 'loopback' }); return makeSecureApp({ host: c.host, mode: c.mode }); };

  it.each(ROUTES)('%s %s: a plain request from this machine (loopback peer, no Origin, a loopback Host) is 401 by default', async (method, path) => {
    const { app, reached } = byDefault();
    const res = await send(app, method, path);
    expect(res.status).toBe(401);
    expect(reached).toHaveLength(0);
  });

  it.each(ROUTES)('%s %s: the same plain request is 200 with CORTEX_SERVER_AUTH=loopback', async (method, path) => {
    const { app, reached } = byLoopback();
    const res = await send(app, method, path);
    expect(res.status).toBe(200);
    expect(reached).toHaveLength(1);
  });

  it('by default the token opens a protected route', async () => {
    const { app } = byDefault();
    expect((await request(app).get('/models').set('Authorization', `Bearer ${TEST_TOKEN}`)).status).toBe(200);
  });
});
