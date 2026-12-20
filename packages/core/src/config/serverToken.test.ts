/**
 * The headless server's credential: one token (explicit, or a 0600 file per port in the global directory), the loopback helpers the
 * server and its clients share, and the client header helper. Every test runs in the per-file throwaway HOME (vitest.setup.ts).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getGlobalConfigDir } from './SettingsLoader.js';
import {
  SERVER_TOKEN_ENV, DEFAULT_SERVER_HOST, DEFAULT_SERVER_AUTH, MIN_EXPLICIT_TOKEN_LENGTH,
  parseServerAuthMode, resolveServerHost, parseCorsOrigins,
  isLoopbackAddress, isLoopbackBind, isLoopbackHostHeader,
  serverTokenPath, readServerToken, resolveServerToken, serverHeaders, withServerAuth,
  resolveSideServerPolicy, checkSideServerRequest, type SideServerPolicy,
} from './serverToken.js';

// This file owns a throwaway home folder that it creates itself and points CORTEX_HOME at. It never removes anything it did not
// create: the one place that deletes (removeOwn) refuses any path that is not inside that folder, which itself must be under the
// temp directory and is never the real home.
let ownHome = '';
const savedCortexHome = process.env.CORTEX_HOME;
function removeOwn(target: string): void {
  const t = path.resolve(target);
  const root = path.resolve(ownHome);
  if (!ownHome || !path.resolve(ownHome).startsWith(path.resolve(os.tmpdir()) + path.sep) || path.basename(root).indexOf('cortex-token-test-') !== 0) throw new Error('refusing to delete: own home is not a temp folder: ' + ownHome);
  if (t === path.resolve(os.homedir()) || (t !== root && !t.startsWith(root + path.sep))) throw new Error('refusing to delete a path this test did not create: ' + t);
  fs.rmSync(t, { recursive: true, force: true });
}
beforeAll(() => { ownHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-token-test-')); process.env.CORTEX_HOME = ownHome; });
afterAll(() => {
  if (savedCortexHome === undefined) delete process.env.CORTEX_HOME; else process.env.CORTEX_HOME = savedCortexHome;
  removeOwn(ownHome);
});

const saved = process.env[SERVER_TOKEN_ENV];
beforeEach(() => { delete process.env[SERVER_TOKEN_ENV]; });
afterEach(() => { if (saved === undefined) delete process.env[SERVER_TOKEN_ENV]; else process.env[SERVER_TOKEN_ENV] = saved; });

const globalDir = () => path.join(ownHome, '.cortex');

describe('defaults since the default flip (release B)', () => {
  it('binds this machine only and wants the token from everyone', () => {
    expect(DEFAULT_SERVER_HOST).toBe('127.0.0.1');
    expect(DEFAULT_SERVER_AUTH).toBe('token');
    expect(resolveServerHost({})).toBe('127.0.0.1');
    expect(resolveServerHost({ CORTEX_SERVER_HOST: '   ' })).toBe('127.0.0.1');
    expect(isLoopbackBind(DEFAULT_SERVER_HOST)).toBe(true);
  });
  it('the old choices are still there, asked for explicitly', () => {
    expect(resolveServerHost({ CORTEX_SERVER_HOST: ' 127.0.0.1 ' })).toBe('127.0.0.1');
    expect(resolveServerHost({ CORTEX_SERVER_HOST: '0.0.0.0' })).toBe('0.0.0.0');
    expect(isLoopbackBind(resolveServerHost({ CORTEX_SERVER_HOST: '0.0.0.0' }))).toBe(false);
    expect(parseServerAuthMode('loopback')).toEqual({ mode: 'loopback' });
    expect(parseServerAuthMode(' Off ')).toEqual({ mode: 'off' });
  });
  it('parses the auth lever and reports a typo instead of guessing', () => {
    expect(parseServerAuthMode(undefined).mode).toBe('token');
    expect(parseServerAuthMode('  ').mode).toBe('token');
    expect(parseServerAuthMode('TOKEN').mode).toBe('token');
    expect(parseServerAuthMode('off').mode).toBe('off');
    expect(parseServerAuthMode('tokne').invalid).toBe('tokne');
  });
  it('the CORS list holds exact origins only, never a wildcard', () => {
    expect(parseCorsOrigins(undefined)).toEqual([]);
    expect(parseCorsOrigins('*')).toEqual([]);
    expect(parseCorsOrigins('https://a.example, https://B.example:8443/ ,http://x.example/path,nonsense,https://a.example'))
      .toEqual(['https://a.example', 'https://b.example:8443']);
  });
});

describe('loopback helpers', () => {
  it('knows loopback peer addresses', () => {
    for (const a of ['127.0.0.1', '127.9.9.9', '::1', '::ffff:127.0.0.1', '::FFFF:127.1.2.3', '[::1]', '::1%lo']) expect(isLoopbackAddress(a), a).toBe(true);
    for (const a of ['0.0.0.0', '10.0.0.5', '192.168.1.2', '::', '::ffff:10.0.0.1', '128.0.0.1', '127.0.0', '127.0.0.256', 'localhost', '', undefined, null]) expect(isLoopbackAddress(a as any), String(a)).toBe(false);
  });
  it('a bind address is loopback only when it keeps the server on this machine', () => {
    expect(isLoopbackBind('127.0.0.1')).toBe(true);
    expect(isLoopbackBind('::1')).toBe(true);
    expect(isLoopbackBind('localhost')).toBe(true);
    expect(isLoopbackBind('0.0.0.0')).toBe(false);
    expect(isLoopbackBind('::')).toBe(false);
    expect(isLoopbackBind('192.168.0.4')).toBe(false);
  });
  it('a Host header is a loopback name with the right port, and a rebinding name is not one', () => {
    expect(isLoopbackHostHeader('localhost:4000', 4000)).toBe(true);
    expect(isLoopbackHostHeader('127.0.0.1:4000', 4000)).toBe(true);
    expect(isLoopbackHostHeader('[::1]:4000', 4000)).toBe(true);
    expect(isLoopbackHostHeader('LOCALHOST:4000', 4000)).toBe(true);
    expect(isLoopbackHostHeader('localhost:4001', 4000)).toBe(false);
    expect(isLoopbackHostHeader('localhost', 4000)).toBe(false);
    expect(isLoopbackHostHeader('localhost', 80)).toBe(true);
    expect(isLoopbackHostHeader('localhost:4000')).toBe(true);
    expect(isLoopbackHostHeader('evil.example:4000', 4000)).toBe(false);
    expect(isLoopbackHostHeader('127.0.0.1.evil.example:4000', 4000)).toBe(false);
    expect(isLoopbackHostHeader('localhost.evil.example', 80)).toBe(false);
    expect(isLoopbackHostHeader('10.0.0.5:4000', 4000)).toBe(false);
    expect(isLoopbackHostHeader('localhost:abc', 4000)).toBe(false);
    expect(isLoopbackHostHeader(undefined, 4000)).toBe(false);
  });
});

describe('the token', () => {
  it('lives in the same global directory as the rest of the harness config', () => {
    expect(path.dirname(serverTokenPath(4100))).toBe(getGlobalConfigDir());
    expect(globalDir().startsWith(os.tmpdir())).toBe(true);
    const other = path.join(ownHome, 'elsewhere');
    process.env.CORTEX_HOME = other;
    try { expect(path.dirname(serverTokenPath(4100))).toBe(getGlobalConfigDir()); expect(getGlobalConfigDir()).toBe(path.join(other, '.cortex')); } finally { process.env.CORTEX_HOME = ownHome; }
  });
  it('CORTEX_SERVER_TOKEN wins and creates no file', () => {
    process.env[SERVER_TOKEN_ENV] = 'x'.repeat(MIN_EXPLICIT_TOKEN_LENGTH + 4);
    expect(resolveServerToken(4101)).toBe('x'.repeat(MIN_EXPLICIT_TOKEN_LENGTH + 4));
    expect(fs.existsSync(serverTokenPath(4101))).toBe(false);
  });
  it('refuses an explicit token that is too short', () => {
    process.env[SERVER_TOKEN_ENV] = 'short';
    expect(() => resolveServerToken(4101)).toThrow(/shorter than/);
  });
  it('creates a random base64url token file, mode 0600, with the directory made 0700', () => {
    removeOwn(globalDir());
    const t = resolveServerToken(4102);
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);   // 32 bytes, base64url, no padding
    const file = serverTokenPath(4102);
    expect(file).toBe(path.join(globalDir(), 'server-4102.token'));
    expect(fs.readFileSync(file, 'utf8').trim()).toBe(t);
    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(globalDir()).mode & 0o777).toBe(0o700);
    }
    // no temporary file is left behind
    expect(fs.readdirSync(globalDir()).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
  it('a folder this call creates is owner-only (0700) even when the umask is open', () => {
    if (process.platform === 'win32') return;
    removeOwn(globalDir());
    const before = process.umask(0);
    try {
      resolveServerToken(4110);
    } finally { process.umask(before); }
    expect(fs.statSync(globalDir()).mode & 0o777).toBe(0o700);
    expect(fs.statSync(serverTokenPath(4110)).mode & 0o777).toBe(0o600);
  });
  it('a folder that already existed keeps its mode (it may hold other files); only the token file is 0600', () => {
    if (process.platform === 'win32') return;
    removeOwn(globalDir());
    fs.mkdirSync(globalDir(), { recursive: true });
    fs.chmodSync(globalDir(), 0o755);
    fs.writeFileSync(path.join(globalDir(), 'keep.txt'), 'other content');
    resolveServerToken(4111);
    expect(fs.statSync(globalDir()).mode & 0o777).toBe(0o755);
    expect(fs.statSync(serverTokenPath(4111)).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(globalDir(), 'keep.txt'), 'utf8')).toBe('other content');
  });
  it('is stable across restarts', () => {
    const a = resolveServerToken(4103);
    expect(resolveServerToken(4103)).toBe(a);
    expect(readServerToken(4103)).toBe(a);
  });
  it('is one token per port', () => {
    expect(resolveServerToken(4104)).not.toBe(resolveServerToken(4105));
  });
  it('tightens a token file that others could read', () => {
    if (process.platform === 'win32') return;
    const a = resolveServerToken(4106);
    fs.chmodSync(serverTokenPath(4106), 0o644);
    expect(resolveServerToken(4106)).toBe(a);
    expect(fs.statSync(serverTokenPath(4106)).mode & 0o777).toBe(0o600);
  });
  it('replaces a damaged file', () => {
    resolveServerToken(4107);
    fs.writeFileSync(serverTokenPath(4107), 'junk');
    const t = resolveServerToken(4107);
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(fs.readFileSync(serverTokenPath(4107), 'utf8').trim()).toBe(t);
  });
  it('a reader never creates the file', () => {
    expect(readServerToken(4199)).toBeUndefined();
    expect(fs.existsSync(serverTokenPath(4199))).toBe(false);
  });
  it('refuses a port that is not a port', () => {
    expect(() => serverTokenPath('../x')).toThrow();
    expect(() => serverTokenPath(70000)).toThrow();
  });
});

describe('serverHeaders (what every client sends)', () => {
  it('adds the bearer token for a server on this machine, by port, by port string or by URL', () => {
    const t = resolveServerToken(4110);
    for (const target of [4110, '4110', 'http://localhost:4110', 'http://127.0.0.1:4110/x', 'http://[::1]:4110']) {
      expect(serverHeaders(target, { 'Content-Type': 'application/json' }), String(target)).toEqual({ 'Content-Type': 'application/json', Authorization: `Bearer ${t}` });
    }
  });
  it('sends nothing when no token is known (a server that does not ask keeps working)', () => {
    expect(serverHeaders(4198, { A: 'b' })).toEqual({ A: 'b' });
    expect(serverHeaders(4198)).toEqual({});
  });
  it('never replaces a caller-supplied Authorization header', () => {
    resolveServerToken(4111);
    expect(serverHeaders(4111, { authorization: 'Bearer mine' })).toEqual({ authorization: 'Bearer mine' });
  });
  it('never sends a token FILE to another host, but does send CORTEX_SERVER_TOKEN', () => {
    resolveServerToken(4112);
    expect(serverHeaders('http://example.org:4112')).toEqual({});
    process.env[SERVER_TOKEN_ENV] = 'e'.repeat(24);
    expect(serverHeaders('http://example.org:4112')).toEqual({ Authorization: `Bearer ${'e'.repeat(24)}` });
  });
  it('does not mutate the base object', () => {
    resolveServerToken(4113);
    const base = { A: 'b' };
    serverHeaders(4113, base);
    expect(base).toEqual({ A: 'b' });
  });
});

describe('withServerAuth (what fetch call sites pass)', () => {
  it('returns init untouched when no token is known', () => {
    const init = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
    expect(withServerAuth(4197, init)).toBe(init);
    expect(withServerAuth(4197, undefined)).toBeUndefined();
  });
  it('adds the Authorization header and keeps the rest of init', () => {
    const t = resolveServerToken(4120);
    const out = withServerAuth('http://localhost:4120', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })!;
    const h = new Headers(out.headers);
    expect(h.get('authorization')).toBe(`Bearer ${t}`);
    expect(h.get('content-type')).toBe('application/json');
    expect((out as any).method).toBe('POST');
    expect((out as any).body).toBe('{}');
  });
  it('works with no init at all (a plain GET)', () => {
    const t = resolveServerToken(4121);
    expect(new Headers(withServerAuth(4121)!.headers).get('authorization')).toBe(`Bearer ${t}`);
  });
  it('keeps a caller-supplied Authorization header', () => {
    resolveServerToken(4122);
    expect(new Headers(withServerAuth(4122, { headers: { Authorization: 'Bearer mine' } })!.headers).get('authorization')).toBe('Bearer mine');
  });
});

describe('side servers (dashboard, terminal window)', () => {
  const loop: SideServerPolicy = { host: '127.0.0.1', allowedOrigins: [] };
  it('bind loopback unless CORTEX_SERVER_HOST says otherwise', () => {
    expect(resolveSideServerPolicy({}).host).toBe('127.0.0.1');
    expect(resolveSideServerPolicy({ CORTEX_SERVER_HOST: '0.0.0.0' }).host).toBe('0.0.0.0');
    expect(resolveSideServerPolicy({ CORTEX_SERVER_CORS_ORIGINS: 'https://a.example,*' }).allowedOrigins).toEqual(['https://a.example']);
  });
  it('lets the server\'s own page and a program with no Origin in', () => {
    expect(checkSideServerRequest(loop, { host: '127.0.0.1:4001' })).toEqual({ ok: true });
    expect(checkSideServerRequest(loop, { host: 'localhost:4001', origin: 'http://localhost:4001' })).toEqual({ ok: true });
    expect(checkSideServerRequest(loop, { host: '127.0.0.1:3001', origin: 'http://127.0.0.1:3001' })).toEqual({ ok: true });
    expect(checkSideServerRequest(loop, {})).toEqual({ ok: true });
  });
  it('refuses another site (403), a rebinding name (421), and a listed origin only when listed', () => {
    expect(checkSideServerRequest(loop, { host: 'localhost:4001', origin: 'https://evil.example' })).toMatchObject({ ok: false, status: 403 });
    expect(checkSideServerRequest(loop, { host: 'localhost:4001', origin: 'null' })).toMatchObject({ ok: false, status: 403 });
    expect(checkSideServerRequest(loop, { host: 'evil.example:4001' })).toMatchObject({ ok: false, status: 421 });
    // rebinding: the page's own origin is evil.example, and the Host check still catches it
    expect(checkSideServerRequest(loop, { host: 'evil.example:4001', origin: 'http://evil.example:4001' })).toMatchObject({ ok: false, status: 421 });
    expect(checkSideServerRequest({ ...loop, allowedOrigins: ['https://ok.example'] }, { host: 'localhost:4001', origin: 'https://ok.example' })).toEqual({ ok: true });
  });
  it('demands the token when the policy carries one, from a header or (only if passed) the query', () => {
    const p: SideServerPolicy = { host: '0.0.0.0', allowedOrigins: [], token: 't'.repeat(30) };
    expect(checkSideServerRequest(p, { host: '10.0.0.5:4001' })).toMatchObject({ ok: false, status: 401 });
    expect(checkSideServerRequest(p, { host: '10.0.0.5:4001', authorization: 'Bearer wrong' })).toMatchObject({ ok: false, status: 401 });
    expect(checkSideServerRequest(p, { host: '10.0.0.5:4001', authorization: `Bearer ${'t'.repeat(30)}` })).toEqual({ ok: true });
    expect(checkSideServerRequest(p, { host: '10.0.0.5:4001', apiKey: 't'.repeat(30) })).toEqual({ ok: true });
    expect(checkSideServerRequest(p, { host: '10.0.0.5:4001', queryToken: 't'.repeat(30) })).toEqual({ ok: true });
  });
});
