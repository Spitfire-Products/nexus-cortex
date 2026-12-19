/**
 * /config/:key reads and writes only settings the harness knows (never an arbitrary environment variable), masks secrets,
 * refuses names that could reach a file or a regular expression, and every route that takes a session id refuses ids that are not
 * letters, digits, "_" and "-".
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';

const home = vi.hoisted(() => {
  const fsx = require('fs'); const osx = require('os'); const px = require('path');
  const h = fsx.mkdtempSync(px.join(osx.tmpdir(), 'cortex-server-config-test-'));
  process.env.CORTEX_HOME = h;
  return h as string;
});

import { configRouter } from '../routes/config.js';
import { sessionsRouter } from '../routes/sessions.js';

const globalEnv = () => path.join(home, '.cortex', '.env');
const readGlobalEnv = () => (fs.existsSync(globalEnv()) ? fs.readFileSync(globalEnv(), 'utf8') : '');

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use(configRouter);
  app.use(sessionsRouter);
  return app;
}

afterAll(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ } });

describe('GET /config/:key', () => {
  const saved: Record<string, string | undefined> = {};
  const setEnv = (k: string, v: string) => { if (!(k in saved)) saved[k] = process.env[k]; process.env[k] = v; };
  afterEach(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  it('refuses a name the settings schema does not know (GH_TOKEN, AWS_*, PATH) and never echoes its value', async () => {
    setEnv('GH_TOKEN', 'ghp_supersecretvalue1234567890');
    setEnv('AWS_SECRET_ACCESS_KEY', 'aws-secret-value-abcdefghijkl');
    const app = makeApp();
    for (const key of ['GH_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'PATH', 'HOME', 'NODE_OPTIONS']) {
      const res = await request(app).get(`/config/${key}`);
      expect(res.status, key).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('supersecret');
      expect(JSON.stringify(res.body)).not.toContain('aws-secret');
    }
  });

  it('masks a secret the schema knows (first 4 and last 4 characters only), and a short secret entirely', async () => {
    setEnv('ANTHROPIC_API_KEY', ['sk', 'ant', 'api03', '0123456789abcdefghij'].join('-'));   // built from parts: a made-up value that must not look like a real key to a secret scanner
    const app = makeApp();
    const res = await request(app).get('/config/ANTHROPIC_API_KEY');
    expect(res.status).toBe(200);
    expect(res.body.value).toBe('sk-a...ghij');
    expect(JSON.stringify(res.body)).not.toContain('0123456789');
    setEnv('OPENAI_API_KEY', 'short');
    expect((await request(app).get('/config/OPENAI_API_KEY')).body.value).toBe('****');
  });

  it('answers for a known setting, with its live flag', async () => {
    setEnv('CORTEX_TOOL_PROFILE', 'lean');
    const res = await request(makeApp()).get('/config/CORTEX_TOOL_PROFILE');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ key: 'CORTEX_TOOL_PROFILE', value: expect.any(String), live: true });
  });

  it('the key list still works', async () => {
    const res = await request(makeApp()).get('/config/keys');
    expect(res.status).toBe(200);
    expect(res.body.keys).toContain('CORTEX_TOOL_PROFILE');
    expect(res.body.keys).not.toContain('GH_TOKEN');
  });
});

describe('PUT /config/:key', () => {
  it('refuses a name the schema does not know and changes nothing (no env var, no file)', async () => {
    const before = readGlobalEnv();
    const app = makeApp();
    const res = await request(app).put('/config/GH_TOKEN').send({ value: 'x' });
    expect(res.status).toBe(404);
    expect(process.env.GH_TOKEN).not.toBe('x');
    for (const key of ['NODE_OPTIONS', 'LD_PRELOAD', 'PATH']) {
      const r = await request(app).put(`/config/${key}`).send({ value: '--require=/tmp/x.js' });
      expect(r.status, key).toBe(404);
    }
    expect(process.env.NODE_OPTIONS ?? '').not.toContain('/tmp/x.js');
    expect(readGlobalEnv()).toBe(before);
  });

  it('refuses a name with a newline or regular-expression characters', async () => {
    const before = readGlobalEnv();
    const app = makeApp();
    for (const key of ['A%0AB%3D1', 'DEBUG%0AINJECTED', '.*', 'A.*', '(DEBUG)', 'DEBUG%3Dtrue', 'DE%5CBUG', '%5E', '..%2F..%2Fx']) {
      const res = await request(app).put(`/config/${key}`).send({ value: 'x' });
      expect(res.status, key).toBe(404);
    }
    expect(readGlobalEnv()).toBe(before);
  });

  it('refuses a value with a line break (it would add a second setting to ~/.cortex/.env)', async () => {
    const before = readGlobalEnv();
    const res = await request(makeApp()).put('/config/CORTEX_TOOL_PROFILE').send({ value: 'lean\nEVIL_SETTING=1' });
    expect(res.status).toBe(400);
    expect(readGlobalEnv()).toBe(before);
    expect(readGlobalEnv()).not.toContain('EVIL_SETTING');
    expect((await request(makeApp()).put('/config/CORTEX_TOOL_PROFILE').send({ value: 'a\rb' })).status).toBe(400);
  });

  it('writes a known setting: one line in the global file, the running process updated', async () => {
    const prev = process.env.CORTEX_TOOL_PROFILE;
    try {
      const res = await request(makeApp()).put('/config/CORTEX_TOOL_PROFILE').send({ value: 'lean' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ key: 'CORTEX_TOOL_PROFILE', value: 'lean' });
      expect(process.env.CORTEX_TOOL_PROFILE).toBe('lean');
      expect(readGlobalEnv().split('\n').filter((l) => l.startsWith('CORTEX_TOOL_PROFILE='))).toEqual(['CORTEX_TOOL_PROFILE=lean']);
      // a second write replaces the line (the key is escaped where the file is rewritten)
      expect((await request(makeApp()).put('/config/CORTEX_TOOL_PROFILE').send({ value: 'full' })).status).toBe(200);
      expect(readGlobalEnv().split('\n').filter((l) => l.startsWith('CORTEX_TOOL_PROFILE='))).toEqual(['CORTEX_TOOL_PROFILE=full']);
    } finally {
      if (prev === undefined) delete process.env.CORTEX_TOOL_PROFILE; else process.env.CORTEX_TOOL_PROFILE = prev;
    }
  });
});

describe('session ids', () => {
  it.each([
    ['GET', '/sessions/..%2F..%2Fetc%2Fpasswd'],
    ['GET', '/sessions/..%2F..%2Fetc%2Fpasswd/messages'],
    ['GET', '/sessions/..%2Fsecret/export'],
    ['DELETE', '/sessions/..%2F..%2Fvictim'],
    ['POST', '/sessions/..%2Fx/load'],
    ['POST', '/sessions/..%2Fx/resume'],
    ['GET', '/sessions/%2Fetc%2Fpasswd'],
    ['GET', '/sessions/a.b'],
    ['GET', '/sessions/a%20b/stats'],
  ])('%s %s is refused with 400 before anything is read', async (method, url) => {
    const res = await (request(makeApp()) as any)[method.toLowerCase()](url);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('Invalid session id');
  });

  it('a well-formed id passes the check (it then fails on its own merits: no orchestrator in this test app)', async () => {
    const res = await request(makeApp()).get('/sessions/3f2b8c1e-9d4a-4b6e-8a7c-1d2e3f4a5b6c');
    expect(res.status).not.toBe(400);
  });
});
