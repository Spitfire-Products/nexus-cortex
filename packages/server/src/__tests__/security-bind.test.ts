/**
 * Bind and start-up policy: the four levers' defaults (127.0.0.1 and token since the default flip), the combinations that refuse to start,
 * and REAL starts on 127.0.0.1 (the only address any test here listens on) checking the middleware order as index.ts mounts it.
 * A wide bind is only ever tested through the pure decision function or a start that is refused before it listens.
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

// only the throwaway home this file made (a mkdtemp folder under the OS temp dir) is ever removed
afterAll(() => {
  const inTemp = path.resolve(home).startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(home).startsWith('cortex-server-bind-test-');
  if (!inTemp) throw new Error(`refusing to remove ${home}: not the temp home this test made`);
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ }
});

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

describe('defaults since the default flip (release B)', () => {
  it('bind 127.0.0.1, auth token, no CORS origins', () => {
    const c = resolveSecurityConfig({});
    expect(c).toMatchObject({ host: '127.0.0.1', mode: 'token', corsOrigins: [] });
    expect(c.invalidMode).toBeUndefined();
  });
  it('a blank lever is the default, not an error', () => {
    expect(resolveSecurityConfig({ CORTEX_SERVER_HOST: '  ', CORTEX_SERVER_AUTH: '' })).toMatchObject({ host: '127.0.0.1', mode: 'token' });
  });
  it('reads the four levers from the environment (the old defaults are still a choice)', () => {
    const c = resolveSecurityConfig({ CORTEX_SERVER_HOST: '0.0.0.0', CORTEX_SERVER_AUTH: 'loopback', CORTEX_SERVER_CORS_ORIGINS: 'https://a.example, https://b.example' });
    expect(c).toMatchObject({ host: '0.0.0.0', mode: 'loopback', corsOrigins: ['https://a.example', 'https://b.example'] });
    expect(resolveSecurityConfig({ CORTEX_SERVER_HOST: '127.0.0.1', CORTEX_SERVER_AUTH: 'token' })).toMatchObject({ host: '127.0.0.1', mode: 'token' });
  });
  it('the default configuration passes its own start-up policy; the old default bind without a token does not', () => {
    const d = resolveSecurityConfig({});
    expect(bindPolicyViolation({ host: d.host, mode: d.mode, tokenAvailable: true })).toBeNull();
    const wide = resolveSecurityConfig({ CORTEX_SERVER_HOST: '0.0.0.0' });
    expect(wide.mode).toBe('token');
    expect(bindPolicyViolation({ host: wide.host, mode: wide.mode, tokenAvailable: false })).toMatch(/no server token available/);
    expect(bindPolicyViolation({ host: wide.host, mode: wide.mode, tokenAvailable: true })).toBeNull();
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
  it('the default (token) on the default (loopback) bind needs a token too: no token, no start', () => {
    const d = resolveSecurityConfig({});
    expect(bindPolicyViolation({ host: d.host, mode: d.mode, tokenAvailable: false })).toMatch(/no server token available/);
  });
  it('token mode needs a token even on loopback; loopback mode on a loopback bind does not', () => {
    expect(bindPolicyViolation({ host: '127.0.0.1', mode: 'token', tokenAvailable: false })).toMatch(/no server token/);
    expect(bindPolicyViolation({ host: '127.0.0.1', mode: 'loopback', tokenAvailable: false })).toBeNull();
  });
  it('an unknown auth value stops the server instead of being guessed', () => {
    expect(bindPolicyViolation({ host: '127.0.0.1', mode: 'loopback', invalidMode: 'tokne', tokenAvailable: true })).toMatch(/not one of/);
  });
});

describe('the start banner (printed by the server; nothing here listens)', () => {
  const strip = (t: string) => t.replace(/\u001b\[[0-9;]*m/g, '');
  /** Build a server (an express app only, no socket), resolve its token as start() does, and capture what the banner prints. */
  function banner(opts: ConstructorParameters<typeof CortexV4Server>[0], env: Record<string, string> = {}): string[] {
    const keys = ['CORTEX_SERVER_AUTH', 'CORTEX_SERVER_TOKEN', 'CORTEX_SERVER_HOST', ...Object.keys(env)];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) delete process.env[k];
    Object.assign(process.env, env);
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(strip(a.map(String).join(' '))); });
    try {
      const s = new CortexV4Server(opts) as any;
      s.prepareSecurity(4991);
      s.printSecurityBanner(4991);
    } finally {
      spy.mockRestore();
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v as string; }
    }
    return lines;
  }

  it('the default says where it listens and has no warning', () => {
    const lines = banner({ port: 4991, stateless: true });
    expect(lines.some((l) => l.includes('[BIND] listening on 127.0.0.1:4991'))).toBe(true);
    expect(lines.some((l) => l.includes('[AUTH] token'))).toBe(true);
    expect(lines.filter((l) => l.includes('[WARN]'))).toEqual([]);
  });

  it('a bind that is not loopback gets exactly one clear warning line, and the token is never printed', () => {
    const lines = banner({ port: 4991, stateless: true, host: '0.0.0.0' });
    const warns = lines.filter((l) => l.includes('[WARN]'));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatch(/bound to 0\.0\.0\.0, not loopback/);
    const token = fs.readFileSync(path.join(home, '.cortex', 'server-4991.token'), 'utf8').trim();
    expect(token.length).toBeGreaterThan(20);
    expect(lines.join('\n')).not.toContain(token);
    // an explicit token from the environment is not printed either
    const explicit = 'q'.repeat(40);
    expect(banner({ port: 4991, stateless: true, host: '0.0.0.0' }, { CORTEX_SERVER_TOKEN: explicit }).join('\n')).not.toContain(explicit);
  });

  it('auth off is announced loudly, on loopback only', () => {
    const lines = banner({ port: 4991, stateless: true, authMode: 'off' });
    expect(lines.some((l) => l.includes('CORTEX_SERVER_AUTH=off'))).toBe(true);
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

  it('refuses a wide bind with the DEFAULT auth mode and no usable token, before listening', async () => {
    process.env.CORTEX_SERVER_TOKEN = 'short';
    const port = await freePort();
    const s = new CortexV4Server({ port, stateless: true, host: '0.0.0.0' });   // auth mode unset = token
    await expect(s.start()).rejects.toThrow(/no server token available/);
    await expect(get(port, '/health')).rejects.toThrow();
  });

  it('refuses CORTEX_SERVER_AUTH set to something that is not token / loopback / off', async () => {
    process.env.CORTEX_SERVER_AUTH = 'tokne';
    const port = await freePort();
    const s = new CortexV4Server({ port, stateless: true, host: '127.0.0.1' });
    await expect(s.start()).rejects.toThrow(/not one of/);
  });

  describe('a real start with every lever unset (the defaults)', () => {
    let server: CortexV4Server; let port: number;
    beforeAll(async () => {
      port = await freePort();
      process.env.CORTEX_SERVER_STRICT_PORT = '1';
      for (const k of ['CORTEX_SERVER_AUTH', 'CORTEX_SERVER_TOKEN', 'CORTEX_SERVER_HOST']) delete process.env[k];
      server = new CortexV4Server({ port, stateless: true });   // no host, no auth mode: what a user who sets nothing gets
      await server.start();
    });
    afterAll(async () => { delete process.env.CORTEX_SERVER_STRICT_PORT; await server.stop(); });

    it('listens on 127.0.0.1 only', () => {
      const tcp = fs.readFileSync('/proc/net/tcp', 'utf8').split('\n').slice(1);
      const hex = port.toString(16).toUpperCase().padStart(4, '0');
      const mine = tcp.filter((l) => l.trim().split(/\s+/)[1]?.endsWith(':' + hex) && l.trim().split(/\s+/)[3] === '0A');
      expect(mine.map((l) => l.trim().split(/\s+/)[1])).toEqual(['0100007F:' + hex]);
    });

    it('a plain request from this machine is refused (401) on a protected route, with either loopback name in Host', async () => {
      for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
        const r = await get(port, '/models', { Host: host });
        expect(r.status, host).toBe(401);
      }
    });

    it('the token (file written before listening) opens it, and both loopback Host names pass the guard', async () => {
      const token = fs.readFileSync(path.join(home, '.cortex', `server-${port}.token`), 'utf8').trim();
      for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
        const r = await get(port, '/models', { Host: host, Authorization: `Bearer ${token}` });
        expect(r.status, host).toBe(200);
      }
      expect((await get(port, '/models', { Authorization: 'Bearer ' + 'z'.repeat(43) })).status).toBe(401);
    });

    it('/health stays open but trimmed; the banner never needed the token printed', async () => {
      const r = await get(port, '/health');
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body).server.projectPath).toBeUndefined();
    });
  });

  describe('a real start with CORTEX_SERVER_AUTH=loopback (the earlier same-machine behaviour)', () => {
    let server: CortexV4Server; let port: number;
    beforeAll(async () => {
      port = await freePort();
      process.env.CORTEX_SERVER_STRICT_PORT = '1';
      process.env.CORTEX_SERVER_AUTH = 'loopback';
      delete process.env.CORTEX_SERVER_TOKEN; delete process.env.CORTEX_SERVER_HOST;
      server = new CortexV4Server({ port, stateless: true });
      await server.start();
    });
    afterAll(async () => { delete process.env.CORTEX_SERVER_STRICT_PORT; delete process.env.CORTEX_SERVER_AUTH; await server.stop(); });

    it('a tokenless plain local request reaches the route (200); a foreign Origin or a rebinding Host still does not', async () => {
      expect((await get(port, '/models', { Host: `127.0.0.1:${port}` })).status).toBe(200);
      expect((await get(port, '/models', { Host: `localhost:${port}` })).status).toBe(200);
      expect((await get(port, '/models', { Origin: 'https://evil.example' })).status).toBe(403);
      expect((await get(port, '/models', { Host: 'evil.example' })).status).toBe(421);
    });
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
