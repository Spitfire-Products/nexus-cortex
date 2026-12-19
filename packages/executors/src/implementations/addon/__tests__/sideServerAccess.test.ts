/**
 * The dashboard (SandboxViewServer) and the terminal window's websocket (TerminalSandbox) bind loopback by default, refuse another site's
 * Origin and a rebinding Host name, and (terminal: always; dashboard: when bound wide) demand a token. Every listener here is on 127.0.0.1.
 */
import { describe, it, expect, afterAll, beforeAll, afterEach } from 'vitest';
import fs from 'fs';
import http from 'http';
import net from 'net';
import WebSocket from 'ws';
import { SandboxViewServer } from '../SandboxViewServer.js';
import { TerminalSandbox } from '../TerminalSandbox.js';

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}

function httpGet(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers, agent: false }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
    });
    req.on('error', reject);
    req.end();
  });
}

const savedEnv: Record<string, string | undefined> = {};
function setEnv(k: string, v: string | undefined) { if (!(k in savedEnv)) savedEnv[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
afterEach(() => { for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

describe('SandboxViewServer (dashboard)', () => {
  const view = SandboxViewServer.getInstance();
  const app = view.getApp();
  const call = (headers: Record<string, string>, token?: string) => new Promise<number>((resolve, reject) => {
    // exercise the express app on an ephemeral 127.0.0.1 listener of our own (the dashboard itself is not started)
    const srv = http.createServer(app).listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      const h = { ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
      httpGet(port, '/health', h).then((r) => { srv.close(); resolve(r.status); }, (e) => { srv.close(); reject(e); });
    });
  });

  it('on its default (loopback) bind: a plain request passes, another site and a rebinding Host name do not', async () => {
    setEnv('CORTEX_SERVER_HOST', undefined);
    expect(await call({})).toBe(200);
    expect(await call({ Host: 'localhost:4001', Origin: 'http://localhost:4001' })).toBe(200);            // its own page
    expect(await call({ Host: 'localhost:4001', Origin: 'https://evil.example' })).toBe(403);             // another site
    expect(await call({ Host: 'evil.example:4001' })).toBe(421);                                            // rebinding
    expect(await call({ Host: 'evil.example:4001', Origin: 'http://evil.example:4001' })).toBe(421);
  });

  it('bound wide (CORTEX_SERVER_HOST=0.0.0.0) it demands the token; with no token it denies everything', async () => {
    setEnv('CORTEX_SERVER_HOST', '0.0.0.0');
    setEnv('CORTEX_SERVER_TOKEN', undefined);
    view.setAccess({});
    expect(await call({ Host: 'server.lan:4001' })).toBe(401);
    expect(await call({ Host: 'server.lan:4001' }, 'anything')).toBe(401);
    view.setAccess({ getToken: () => 'dashboard-token-' + 'z'.repeat(20) });
    expect(await call({ Host: 'server.lan:4001' })).toBe(401);
    expect(await call({ Host: 'server.lan:4001' }, 'wrong')).toBe(401);
    expect(await call({ Host: 'server.lan:4001' }, 'dashboard-token-' + 'z'.repeat(20))).toBe(200);
    view.setAccess({});
  });

  it('refuses to start wide with no token available, before listening', async () => {
    setEnv('ENABLE_DASHBOARD', 'true');
    setEnv('CORTEX_SERVER_HOST', '0.0.0.0');
    setEnv('CORTEX_SERVER_TOKEN', undefined);
    view.setAccess({});
    await expect(view.start(await freePort())).rejects.toThrow(/not loopback, and no server token/);
  });

  it('really starts on 127.0.0.1 by default and listens on nothing else', async () => {
    setEnv('ENABLE_DASHBOARD', 'true');
    setEnv('CORTEX_SERVER_HOST', undefined);
    const port = await freePort();
    setEnv('DASHBOARD_PORT', String(port));
    await view.start();
    try {
      const hex = port.toString(16).toUpperCase().padStart(4, '0');
      const rows = fs.readFileSync('/proc/net/tcp', 'utf8').split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter((c) => c[1]?.endsWith(':' + hex) && c[3] === '0A');
      expect(rows.map((c) => c[1])).toEqual(['0100007F:' + hex]);
      expect((await httpGet(port, '/health', { Host: `127.0.0.1:${port}` })).status).toBe(200);
      expect((await httpGet(port, '/health', { Host: 'evil.example' })).status).toBe(421);
      // the socket handshake gets the same check: a foreign Origin is refused
      const io = await httpGet(port, '/socket.io/?EIO=4&transport=polling', { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example' });
      expect(io.status).toBe(403);
      const ioRebind = await httpGet(port, '/socket.io/?EIO=4&transport=polling', { Host: 'evil.example' });
      expect(ioRebind.status).toBe(403);
    } finally {
      await view.stop();
    }
  });
});

describe('TerminalSandbox websocket server', () => {
  let ts: any; let port: number;
  beforeAll(async () => {
    port = await freePort();
    ts = new TerminalSandbox({ shell: '/bin/sh' });
    ts.wsPort = port;
    await ts.startWebSocketServer();      // the shell is NOT started: no process is spawned by this test
  });
  afterAll(async () => {
    for (const c of ts.wss?.clients ?? []) c.terminate();
    await new Promise<void>((r) => ts.wss.close(() => r()));
    await new Promise<void>((r) => ts.server.close(() => r()));
  });

  it('listens on 127.0.0.1 only', () => {
    const hex = port.toString(16).toUpperCase().padStart(4, '0');
    const rows = fs.readFileSync('/proc/net/tcp', 'utf8').split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter((c) => c[1]?.endsWith(':' + hex) && c[3] === '0A');
    expect(rows.map((c) => c[1])).toEqual(['0100007F:' + hex]);
  });

  it('serves its page only with the token, and not to another site or a rebinding name', async () => {
    const token = ts.accessToken as string;
    expect((await httpGet(port, '/')).status).toBe(401);
    expect((await httpGet(port, '/?token=wrong')).status).toBe(401);
    const page = await httpGet(port, `/?token=${token}`);
    expect(page.status).toBe(200);
    // the page connects to its own host with the token it was opened with, never a fixed ws://localhost:3001
    expect(page.body).toMatch(/new URLSearchParams\(location\.search\)\.get\('token'\)/);
    expect(page.body).not.toMatch(/ws:\/\/localhost:\d+/);
    expect((await httpGet(port, `/?token=${token}`, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await httpGet(port, `/?token=${token}`, { Host: 'evil.example' })).status).toBe(421);
  });

  const open = (url: string, headers: Record<string, string> = {}) => new Promise<{ opened: boolean; status?: number }>((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on('open', () => { ws.close(); resolve({ opened: true }); });
    ws.on('unexpected-response', (_req, res) => { res.resume(); resolve({ opened: false, status: res.statusCode }); });
    ws.on('error', () => resolve({ opened: false }));
  });

  it('refuses a websocket upgrade without the token (401), from another site (403) or with a rebinding Host (421)', async () => {
    const token = ts.accessToken as string;
    expect(await open(`ws://127.0.0.1:${port}/`)).toEqual({ opened: false, status: 401 });
    expect(await open(`ws://127.0.0.1:${port}/?token=wrong`)).toEqual({ opened: false, status: 401 });
    expect(await open(`ws://127.0.0.1:${port}/?token=${token}`, { Origin: 'https://evil.example' })).toEqual({ opened: false, status: 403 });
    expect(await open(`ws://127.0.0.1:${port}/?token=${token}`, { Host: 'evil.example' })).toEqual({ opened: false, status: 421 });
  });

  it('accepts the upgrade with the token from the page\'s own origin, or with no Origin', async () => {
    const token = ts.accessToken as string;
    expect((await open(`ws://127.0.0.1:${port}/?token=${token}`)).opened).toBe(true);
    expect((await open(`ws://127.0.0.1:${port}/?token=${token}`, { Origin: `http://127.0.0.1:${port}` })).opened).toBe(true);
  });
});
