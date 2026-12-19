/**
 * Bind and start-up policy: the four levers' defaults of this release, the combinations that refuse to start, and one REAL start on
 * 127.0.0.1 (the only address any test here listens on) checking the middleware order as index.ts mounts it.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import net from 'net';
import http from 'http';

// nothing may touch the real ~/.cortex: the token file goes under a throwaway home
const home = vi.hoisted(() => {
  const fsx = require('fs'); const osx = require('os'); const px = require('path');
  const h = fsx.mkdtempSync(px.join(osx.tmpdir(), 'cortex-server-bind-test-'));
  process.env.CORTEX_HOME = h;
  process.env.ENABLE_DASHBOARD = 'false';
  return h as string;
});

import { CortexV4Server } from '../index.js';
import { bindPolicyViolation, resolveSecurityConfig } from '../middleware/security.js';

afterAll(() => { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ } });

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}

function get(port: number, urlPath: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', headers, agent: false }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('defaults of this release (the next release flips them)', () => {
  it('bind 0.0.0.0, auth loopback, no CORS origins', () => {
    const c = resolveSecurityConfig({});
    expect(c).toMatchObject({ host: '0.0.0.0', mode: 'loopback', corsOrigins: [] });
  });
  it('reads the four levers from the environment', () => {
    const c = resolveSecurityConfig({ CORTEX_SERVER_HOST: '127.0.0.1', CORTEX_SERVER_AUTH: 'token', CORTEX_SERVER_CORS_ORIGINS: 'https://a.example, https://b.example' });
    expect(c).toMatchObject({ host: '127.0.0.1', mode: 'token', corsOrigins: ['https://a.example', 'https://b.example'] });
  });
});

describe('bindPolicyViolation (the refusals, pure)', () => {
  const ok = { tokenAvailable: true };
  it('off is only for loopback binds', () => {
    expect(bindPolicyViolation({ host: '0.0.0.0', mode: 'off', ...ok })).toMatch(/refusing to start/);
    expect(bindPolicyViolation({ host: '192.168.1.5', mode: 'off', ...ok })).toMatch(/loopback/);
    expect(bindPolicyViolation({ host: '::', mode: 'off', ...ok })).toMatch(/refusing/);
    expect(bindPolicyViolation({ host: '127.0.0.1', mode: 'off', tokenAvailable: false })).toBeNull();
    expect(bindPolicyViolation({ host: '::1', mode: 'off', tokenAvailable: false })).toBeNull();
    expect(bindPolicyViolation({ host: 'localhost', mode: 'off', tokenAvailable: false })).toBeNull();
  });
  it('a non-loopback bind needs a usable token; with one it may start', () => {
    expect(bindPolicyViolation({ host: '0.0.0.0', mode: 'loopback', tokenAvailable: false })).toMatch(/no server token/);
    expect(bindPolicyViolation({ host: '0.0.0.0', mode: 'token', tokenAvailable: false })).toMatch(/no server token/);
    expect(bindPolicyViolation({ host: '0.0.0.0', mode: 'loopback', tokenAvailable: true })).toBeNull();
    expect(bindPolicyViolation({ host: '0.0.0.0', mode: 'token', tokenAvailable: true })).toBeNull();
    expect(bindPolicyViolation({ host: '10.1.2.3', mode: 'token', tokenAvailable: true })).toBeNull();
  });
  it('token mode needs a token even on loopback; loopback mode on a loopback bind does not', () => {
    expect(bindPolicyViolation({ host: '127.0.0.1', mode: 'token', tokenAvailable: false })).toMatch(/no server token/);
    expect(bindPolicyViolation({ host: '127.0.0.1', mode: 'loopback', tokenAvailable: false })).toBeNull();
  });
  it('an unknown auth value stops the server instead of being guessed', () => {
    expect(bindPolicyViolation({ host: '127.0.0.1', mode: 'loopback', invalidMode: 'tokne', tokenAvailable: true })).toMatch(/not one of/);
  });
});

describe('CortexV4Server.start()', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { for (const k of ['CORTEX_SERVER_AUTH', 'CORTEX_SERVER_TOKEN', 'CORTEX_SERVER_HOST', 'CORTEX_SERVER_STRICT_PORT']) { saved[k] = process.env[k]; delete process.env[k]; } });
  afterEach(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  it('refuses a wide bind with auth off, before listening on anything', async () => {
    const port = await freePort();
    const s = new CortexV4Server({ port, stateless: true, host: '0.0.0.0', authMode: 'off' });
    await expect(s.start()).rejects.toThrow(/CORTEX_SERVER_AUTH=off/);
    // nothing is listening on that port
    await expect(get(port, '/health')).rejects.toThrow();
  });

  it('refuses a wide bind when no token can be had (a too-short explicit token), before listening', async () => {
    process.env.CORTEX_SERVER_TOKEN = 'short';
    const port = await freePort();
    const s = new CortexV4Server({ port, stateless: true, host: '0.0.0.0', authMode: 'token' });
    await expect(s.start()).rejects.toThrow(/no server token available/);
    await expect(get(port, '/health')).rejects.toThrow();
  });

  it('refuses CORTEX_SERVER_AUTH set to something that is not token / loopback / off', async () => {
    process.env.CORTEX_SERVER_AUTH = 'tokne';
    const port = await freePort();
    const s = new CortexV4Server({ port, stateless: true, host: '127.0.0.1' });
    await expect(s.start()).rejects.toThrow(/not one of/);
  });

  describe('a real start on 127.0.0.1', () => {
    let server: CortexV4Server; let port: number;
    beforeAll(async () => {
      port = await freePort();
      process.env.CORTEX_SERVER_STRICT_PORT = '1';
      server = new CortexV4Server({ port, stateless: true, host: '127.0.0.1', authMode: 'loopback' });
      await server.start();
    });
    afterAll(async () => { delete process.env.CORTEX_SERVER_STRICT_PORT; await server.stop(); });

    it('listens on 127.0.0.1 only and keeps its port', async () => {
      expect(server.getPort()).toBe(port);
      const tcp = fs.readFileSync('/proc/net/tcp', 'utf8').split('\n').slice(1);
      const hex = port.toString(16).toUpperCase().padStart(4, '0');
      const mine = tcp.filter((l) => l.trim().split(/\s+/)[1]?.endsWith(':' + hex) && l.trim().split(/\s+/)[3] === '0A');
      expect(mine.length).toBe(1);
      expect(mine[0].trim().split(/\s+/)[1]).toBe('0100007F:' + hex);   // 127.0.0.1
    });

    it('created the token file for its port: mode 0600, a random 32-byte base64url token', () => {
      const file = path.join(home, '.cortex', `server-${port}.token`);
      expect(fs.readFileSync(file, 'utf8').trim()).toMatch(/^[A-Za-z0-9_-]{43}$/);
      if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    });

    it('answers a plain local request, trims nothing for it, and refuses a rebinding Host and a foreign Origin (the real middleware order)', async () => {
      const ok = await get(port, '/health', { Host: `127.0.0.1:${port}` });
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.body).server.projectPath).toEqual(expect.any(String));
      const rebind = await get(port, '/health', { Host: 'evil.example' });
      expect(rebind.status).toBe(421);
      const origin = await get(port, '/health', { Origin: 'https://evil.example' });
      expect(origin.status).toBe(403);
      const cfg = await get(port, '/config/GH_TOKEN');
      expect(cfg.status).toBe(404);
    });

    it('/shutdown needs the token even from this machine', async () => {
      const req = (headers: Record<string, string>) => new Promise<number>((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, path: '/shutdown', method: 'POST', headers, agent: false }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
        r.on('error', reject); r.end();
      });
      expect(await req({})).toBe(401);
      // (the token path that really stops the server is covered by the end-to-end check on the built CLI)
    });
  });
});
