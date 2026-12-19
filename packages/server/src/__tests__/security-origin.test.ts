/**
 * Browser vectors: CORS (none unless listed, never `*`, no credentials), the Origin and Host guards (before any body is parsed),
 * the JSON-only rule (no form post reaches an acting route), and the absence of the form parser.
 */
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { makeSecureApp, TEST_TOKEN } from './helpers/securityApp.js';

const json = '{"model":"m","messages":[{"role":"user","content":"hi"}]}';

describe('CORS', () => {
  it('sends no CORS headers at all by default, for any caller', async () => {
    const { app } = makeSecureApp();
    const plain = await request(app).get('/health');
    expect(Object.keys(plain.headers).filter((h) => h.startsWith('access-control-'))).toEqual([]);
    const evil = await request(app).get('/health').set('Origin', 'https://evil.example');
    expect(Object.keys(evil.headers).filter((h) => h.startsWith('access-control-'))).toEqual([]);
  });

  it('a preflight from https://evil.example gets no allow-origin header and a non-2xx', async () => {
    const { app } = makeSecureApp();
    const res = await request(app).options('/v1/messages')
      .set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'POST').set('Access-Control-Request-Headers', 'content-type,authorization');
    expect(res.status).toBe(403);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('a listed origin gets its own origin back (never *), no credentials, and its preflight is a 204', async () => {
    const { app } = makeSecureApp({ corsOrigins: ['https://app.example'] });
    const pre = await request(app).options('/v1/messages')
      .set('Origin', 'https://app.example').set('Access-Control-Request-Method', 'POST').set('Access-Control-Request-Headers', 'content-type,authorization');
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe('https://app.example');
    expect(pre.headers['access-control-allow-credentials']).toBeUndefined();
    expect(pre.headers['access-control-allow-headers']).toMatch(/authorization/i);

    const real = await request(app).get('/health').set('Origin', 'https://app.example');
    expect(real.status).toBe(200);
    expect(real.headers['access-control-allow-origin']).toBe('https://app.example');
    // a different origin is still refused
    expect((await request(app).get('/health').set('Origin', 'https://other.example')).status).toBe(403);
    expect((await request(app).get('/health').set('Origin', 'null')).status).toBe(403);
  });

  it('a listed origin still needs the token: the page is not "this machine"', async () => {
    const { app, reached } = makeSecureApp({ corsOrigins: ['https://app.example'] });
    const noToken = await request(app).post('/v1/messages').set('Origin', 'https://app.example').set('Content-Type', 'application/json').send(json);
    expect(noToken.status).toBe(401);
    const withToken = await request(app).post('/v1/messages').set('Origin', 'https://app.example').set('Authorization', `Bearer ${TEST_TOKEN}`).set('Content-Type', 'application/json').send(json);
    expect(withToken.status).toBe(200);
    expect(withToken.headers['access-control-allow-origin']).toBe('https://app.example');
    expect(reached).toHaveLength(1);
  });
});

describe('Origin guard (403, before the body is parsed)', () => {
  it('refuses an urlencoded POST with a foreign Origin and never reaches a parser or a route', async () => {
    const { app, reached } = makeSecureApp();
    const res = await request(app).post('/v1/messages').set('Origin', 'https://evil.example')
      .set('Content-Type', 'application/x-www-form-urlencoded').send('messages[0][role]=user&messages[0][content]=rm+-rf');
    expect(res.status).toBe(403);
    expect(reached).toHaveLength(0);
  });

  it('refuses a foreign Origin on every method, even with the token', async () => {
    const { app, reached } = makeSecureApp({ mode: 'token' });
    for (const m of ['get', 'post', 'put', 'delete'] as const) {
      const res = await (request(app) as any)[m]('/models').set('Origin', 'https://evil.example').set('Authorization', `Bearer ${TEST_TOKEN}`);
      expect(res.status, m).toBe(403);
    }
    expect(reached).toHaveLength(0);
  });

  it('a request with no Origin passes the guard (the command line, scripts, the terminal UIs never send one)', async () => {
    const { app } = makeSecureApp();
    expect((await request(app).post('/v1/messages').set('Content-Type', 'application/json').send(json)).status).toBe(200);
  });
});

describe('Host guard (421, loopback bind)', () => {
  it('refuses a Host that is not a loopback name: DNS rebinding', async () => {
    const { app, reached } = makeSecureApp({ host: '127.0.0.1' });
    for (const host of ['evil.example', 'evil.example:4000', '127.0.0.1.evil.example', 'localhost.evil.example:4000', '10.0.0.5:4000']) {
      const res = await request(app).get('/health').set('Host', host);
      expect(res.status, host).toBe(421);
    }
    expect(reached).toHaveLength(0);
    // ...even when the page says it is same-origin and even with the token (the Host is the proof of rebinding)
    const same = await request(app).post('/v1/messages').set('Host', 'evil.example:4000').set('Origin', 'http://evil.example:4000')
      .set('Authorization', `Bearer ${TEST_TOKEN}`).set('Content-Type', 'application/json').send(json);
    expect(same.status).toBe(403);
    const sameNoOrigin = await request(app).post('/v1/messages').set('Host', 'evil.example:4000')
      .set('Authorization', `Bearer ${TEST_TOKEN}`).set('Content-Type', 'application/json').send(json);
    expect(sameNoOrigin.status).toBe(421);
  });

  it.each(['localhost', 'localhost:4000', '127.0.0.1:4000', '127.8.8.8:1', '[::1]:4000', 'LOCALHOST:4000'])('accepts the loopback name %s', async (host) => {
    const { app } = makeSecureApp({ host: '127.0.0.1', mode: 'token' });
    const res = await request(app).get('/health').set('Host', host);
    expect(res.status).toBe(200);
  });

  it('a bind to every interface does not check the Host name (other machines reach it by their own names; the credential decides)', async () => {
    const { app } = makeSecureApp({ host: '0.0.0.0', mode: 'token' });
    expect((await request(app).get('/health').set('Host', 'server.lan:4000')).status).toBe(200);
  });
});

describe('JSON only (415), and no form parser', () => {
  it('a form post from this machine (no Origin) is refused with 415 and never parsed', async () => {
    const { app, reached } = makeSecureApp();
    const res = await request(app).post('/v1/messages').set('Content-Type', 'application/x-www-form-urlencoded').send('messages[0][role]=user&messages[0][content]=hi');
    expect(res.status).toBe(415);
    expect(res.body.error.type).toBe('invalid_request_error');
    expect(reached).toHaveLength(0);
  });

  it.each([
    ['application/x-www-form-urlencoded', 'a=1'],
    ['multipart/form-data; boundary=x', '--x--'],
    ['text/plain', json],
    ['application/xml', '<a/>'],
  ])('%s with a body is 415 on the acting routes', async (type, body) => {
    const { app, reached } = makeSecureApp();
    for (const path of ['/v1/messages', '/permissions/tool/Bash', '/sessions/new']) {
      const res = await request(app).post(path).set('Authorization', `Bearer ${TEST_TOKEN}`).set('Content-Type', type).send(body);
      expect(res.status, `${path} ${type}`).toBe(415);
    }
    expect(reached).toHaveLength(0);
  });

  it('application/json (with a charset) passes; other JSON flavours are not what the parser reads, so they are refused too', async () => {
    const { app } = makeSecureApp();
    expect((await request(app).post('/v1/messages').set('Content-Type', 'application/json; charset=utf-8').send(json)).status).toBe(200);
    expect((await request(app).post('/v1/messages').set('Content-Type', 'application/vnd.api+json').send(json)).status).toBe(415);
  });

  it('a POST with no body (shutdown, sessions/new with nothing) is not a 415, whatever its Content-Type', async () => {
    const { app } = makeSecureApp({ mode: 'token' });
    const bare = await request(app).post('/sessions/new').set('Authorization', `Bearer ${TEST_TOKEN}`);
    expect(bare.status).toBe(200);
    // what `curl -X POST -d ''` sends: a form content type and an empty body
    const empty = await request(app).post('/shutdown').set('Authorization', `Bearer ${TEST_TOKEN}`).set('Content-Type', 'application/x-www-form-urlencoded').set('Content-Length', '0');
    expect(empty.status).toBe(200);
  });

  it('the form parser is gone from index.ts (a cross-site form post cannot be parsed even if every guard failed)', async () => {
    const { readFileSync } = await import('fs');
    const { join } = await import('path');
    const src = readFileSync(join(__dirname, '..', 'index.ts'), 'utf8');
    expect(src).not.toMatch(/express\.urlencoded\(/);
    // and the guards come before the JSON parser in the file's middleware order
    expect(src.indexOf('installSecurity(this.app')).toBeGreaterThan(-1);
    expect(src.indexOf('installSecurity(this.app')).toBeLessThan(src.indexOf('express.json('));
  });
});

describe('Sec-Fetch-Site', () => {
  it('cross-site and same-site fetches of this machine\'s server need the token', async () => {
    const { app } = makeSecureApp();
    for (const site of ['cross-site', 'same-site']) {
      expect((await request(app).get('/models').set('Sec-Fetch-Site', site)).status, site).toBe(401);
    }
    expect((await request(app).get('/models').set('Sec-Fetch-Site', 'cross-site').set('Authorization', `Bearer ${TEST_TOKEN}`)).status).toBe(200);
  });
});
