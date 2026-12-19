/**
 * GET /health/config lists the server's access levers (host, auth mode, token, browser origins) and never the token's value. The app is
 * the real security chain + the real health router (helpers/securityApp.ts); nothing listens on a fixed port.
 */
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { makeSecureApp, TEST_TOKEN } from './helpers/securityApp.js';

// built from parts so no secret scanner matches a literal
const MADE_UP_ENV_TOKEN = ['made', 'up', 'env', 'token'].join('-') + '-' + 'z'.repeat(24);
const saved = process.env.CORTEX_SERVER_TOKEN;
afterEach(() => { if (saved === undefined) delete process.env.CORTEX_SERVER_TOKEN; else process.env.CORTEX_SERVER_TOKEN = saved; });

describe('/health/config and the server access levers', () => {
  it('lists the four levers; the token shows as set and its value is not in the body', async () => {
    process.env.CORTEX_SERVER_TOKEN = MADE_UP_ENV_TOKEN;
    const { app } = makeSecureApp({ mode: 'token', realHealth: true });
    const res = await request(app).get('/health/config').set('Authorization', `Bearer ${TEST_TOKEN}`);
    expect(res.status).toBe(200);
    const levers = (res.body.groups as Array<{ levers: Array<{ key: string; effective: string }> }>).flatMap((g) => g.levers);
    const by = (k: string) => levers.find((l) => l.key === k);
    for (const k of ['CORTEX_SERVER_HOST', 'CORTEX_SERVER_AUTH', 'CORTEX_SERVER_TOKEN', 'CORTEX_SERVER_CORS_ORIGINS']) expect(by(k), k).toBeDefined();
    expect(by('CORTEX_SERVER_TOKEN')!.effective).toBe('SET (redacted)');
    expect(res.text).not.toContain(MADE_UP_ENV_TOKEN);
    expect(res.text).not.toContain(TEST_TOKEN);
  });
  it('with no token in the environment the lever reads unset', async () => {
    delete process.env.CORTEX_SERVER_TOKEN;
    const { app } = makeSecureApp({ mode: 'token', realHealth: true });
    const res = await request(app).get('/health/config').set('Authorization', `Bearer ${TEST_TOKEN}`);
    const levers = (res.body.groups as Array<{ levers: Array<{ key: string; effective: string }> }>).flatMap((g) => g.levers);
    expect(levers.find((l) => l.key === 'CORTEX_SERVER_TOKEN')!.effective).toBe('unset');
  });
});
