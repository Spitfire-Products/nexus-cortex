/**
 * refreshBrowserSecret — "refresh import" for a saved sign-in whose credential was rolled (operator 2026-12-17): re-read ONE site from the
 * browser profile it was imported from, REPLACE its cookies, KEEP the site and its grant. A fabricated Chrome profile (Linux v10 values, DB
 * version 24) in a temp HOME; temp vault + grants with an explicit key; never ~/.cortex, a real browser or the Keychain. Values are asserted
 * AGAINST everywhere (counts only).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { createRequire } from 'module';
import { putSite, listSites, getSiteForRelease } from './sessionVault.js';
import { clearSessionGrants, hasSessionGrant, readGrantForSite, setGrant } from './sessionRelease.js';
import { findChromeProfiles, importChromeSites, chromeKey } from './sessionImport.js';
import { listBrowserSecrets, refreshBrowserSecret, grantBrowserSecret } from './sessionBrowserSecrets.js';
import { loadSessionFloorPolicy } from '../middleware/permissions/DefaultPolicies.js';

const env = { CORTEX_SECRETS_KEY: 'test-master-refresh' } as NodeJS.ProcessEnv;
const T0 = 1_800_000_000_000;       // the original import
const T1 = 1_800_000_500_000;       // the refresh
let home: string; let vaultFile: string; let grantsFile: string;

const enc = (value: string, host: string) => {
  const c = crypto.createCipheriv('aes-128-cbc', chromeKey('peanuts', 'linux'), Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from('v10'), c.update(Buffer.concat([crypto.createHash('sha256').update(host).digest(), Buffer.from(value)])), c.final()]);
};
const US_1601 = (epochS: number) => (BigInt(epochS) + 11644473600n) * 1_000_000n;
interface FixtureCookie { host: string; name: string; value: string; exp?: number }
/** (Re)write the fabricated profile: what the browser holds right now. A second call = the browser after the site rolled its session. */
function browserHolds(cookies: FixtureCookie[], profileDir = 'Default') {
  const root = path.join(home, '.config', 'google-chrome');
  const dir = path.join(root, profileDir, 'Network');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, 'Local State'), JSON.stringify({ profile: { info_cache: { [profileDir]: { name: `Person ${profileDir}` } } } }));
  fs.rmSync(path.join(dir, 'Cookies'), { force: true });
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as any;
  const db = new DatabaseSync(path.join(dir, 'Cookies'));
  db.exec(`CREATE TABLE meta(key TEXT, value TEXT); INSERT INTO meta VALUES('version','24');
    CREATE TABLE cookies(host_key TEXT, top_frame_site_key TEXT, has_cross_site_ancestor INTEGER, name TEXT, value TEXT, encrypted_value BLOB,
      path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, has_expires INTEGER, is_persistent INTEGER, samesite INTEGER)`);
  const ins = db.prepare('INSERT INTO cookies VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
  for (const c of cookies) ins.run(c.host, '', 0, c.name, '', enc(c.value, c.host), '/', c.exp ? US_1601(c.exp) : 0n, 1, 1, c.exp ? 1 : 0, c.exp ? 1 : 0, 1);
  db.close();
}
const profiles = () => findChromeProfiles({ platform: 'linux', home, env: {} });
const base = () => ({ vaultFile, grantsFile, env, platform: 'linux' as const, getPassword: () => 'peanuts', profiles: profiles() });
/** the original import, exactly as the importer writes it (source = 'chrome:Default') */
async function importOriginal(sites = ['github.com']) { await importChromeSites(profiles()[0]!, sites, { platform: 'linux', vaultFile, env, getPassword: () => 'peanuts', now: T0, allowSensitive: true }); }
const floorAllows = async (sessionId: string, site = 'github.com') => {
  const d = await loadSessionFloorPolicy({ vaultFile, grantsFile }).evaluate({ toolName: 'nexus-browser__load_session', toolInput: { site }, sessionId, approvalMode: { autoApproveActions: true } } as any);
  return d.allowed === true;
};
const values = (site = 'github.com') => Object.fromEntries(getSiteForRelease(site, vaultFile, env).cookies.map((c) => [c.name, c.value]));

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-refresh-home-'));
  vaultFile = path.join(home, 'session-vault.enc'); grantsFile = path.join(home, 'grants.json');
  clearSessionGrants();
  browserHolds([
    { host: '.github.com', name: 'user_session', value: 'OLD-SESSION-VALUE', exp: 1_900_000_000 },
    { host: 'github.com', name: 'logged_in', value: 'OLD-FLAG', exp: 1_900_000_000 },
    { host: '.chase.com', name: 'bank', value: 'OLD-BANK', exp: 1_900_000_000 },
  ]);
});
afterEach(() => { clearSessionGrants(); fs.rmSync(home, { recursive: true, force: true }); });

describe('refreshBrowserSecret', () => {
  it("replaces the stored cookies, updates importedAt / expiresAt, keeps the site and its 'always' grant; counts only", async () => {
    await importOriginal();
    grantBrowserSecret('github.com', 'always', { vaultFile, grantsFile, now: T0 + 1000 });
    expect(values()).toEqual({ user_session: 'OLD-SESSION-VALUE', logged_in: 'OLD-FLAG' });
    // the site rolled the credential: the browser now holds new values, a third cookie and a later expiry
    browserHolds([
      { host: '.github.com', name: 'user_session', value: 'NEW-SESSION-VALUE', exp: 2_000_000_000 },
      { host: 'github.com', name: 'logged_in', value: 'NEW-FLAG', exp: 1_950_000_000 },
      { host: '.github.com', name: 'extra', value: 'NEW-EXTRA', exp: 1_950_000_000 },
    ]);
    const r = await refreshBrowserSecret('GitHub.com ', { ...base(), now: T1 });
    expect(r).toMatchObject({ status: 'refreshed', site: 'github.com', cookies: 3, skipped: 0, profile: 'chrome:Default' });
    expect(values()).toEqual({ user_session: 'NEW-SESSION-VALUE', logged_in: 'NEW-FLAG', extra: 'NEW-EXTRA' });   // REPLACED, not merged
    const [s] = listSites(vaultFile);
    expect(s).toMatchObject({ site: 'github.com', source: 'chrome:Default', importedAt: T1, expiresAt: 2_000_000_000, cookieCount: 3 });
    const rows = listBrowserSecrets({ vaultFile, grantsFile, now: T1 });
    expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ site: 'github.com', importedAt: T1, grant: 'always', cookieCount: 3 });
    expect(r.status === 'refreshed' && r.row.grant).toBe('always');
    expect(readGrantForSite('github.com', grantsFile)).toMatchObject({ mode: 'always', at: T0 + 1000, importedAt: T1 });   // the original grant time stays
    const printed = JSON.stringify(r) + JSON.stringify(rows);
    for (const v of ['OLD-SESSION-VALUE', 'NEW-SESSION-VALUE', 'NEW-FLAG', 'NEW-EXTRA']) expect(printed).not.toContain(v);
  });

  it("the kept 'always' grant still releases with nobody asked (the floor under auto-approve); a plain re-import of the same site would have made it stale", async () => {
    await importOriginal();
    grantBrowserSecret('github.com', 'always', { vaultFile, grantsFile });
    expect(await floorAllows('sched-1')).toBe(true);
    await refreshBrowserSecret('github.com', { ...base(), now: T1 });
    expect(await floorAllows('sched-1')).toBe(true);
    await importChromeSites(profiles()[0]!, ['github.com'], { platform: 'linux', vaultFile, env, getPassword: () => 'peanuts', now: T1 + 1000 });   // control: the import path
    expect(await floorAllows('sched-1')).toBe(false);
  });

  it("keeps a 'this session' grant for the calling session (and no other); no grant stays no grant", async () => {
    await importOriginal();
    grantBrowserSecret('github.com', 'session', { vaultFile, grantsFile, sessionId: 'tui-1' });
    expect(hasSessionGrant('github.com', T0, 'tui-1')).toBe(true);
    const r = await refreshBrowserSecret('github.com', { ...base(), now: T1, sessionId: 'tui-1' });
    expect(r.status).toBe('refreshed');
    expect(hasSessionGrant('github.com', T1, 'tui-1')).toBe(true); expect(hasSessionGrant('github.com', T0, 'tui-1')).toBe(false);
    expect(listBrowserSecrets({ vaultFile, grantsFile, sessionId: 'tui-1' })[0]!.grant).toBe('session');
    expect(listBrowserSecrets({ vaultFile, grantsFile, sessionId: 'other' })[0]!.grant).toBe('none');
    expect(readGrantForSite('github.com', grantsFile)).toBeUndefined();   // never written to disk
    // a site with no grant stays at none
    grantBrowserSecret('github.com', 'none', { vaultFile, grantsFile, sessionId: 'tui-1' });
    await refreshBrowserSecret('github.com', { ...base(), now: T1 + 1000, sessionId: 'tui-1' });
    expect(listBrowserSecrets({ vaultFile, grantsFile, sessionId: 'tui-1' })[0]!.grant).toBe('none');
    expect(readGrantForSite('github.com', grantsFile)).toBeUndefined();
  });

  it('an unknown site changes nothing and says to import it', async () => {
    await importOriginal();
    const before = fs.readFileSync(vaultFile, 'utf8');
    await expect(refreshBrowserSecret('example.org', base())).rejects.toThrow(/no saved sign-in for example\.org — import one first/);
    await expect(refreshBrowserSecret('', base())).rejects.toThrow(/no saved sign-in/);
    expect(fs.readFileSync(vaultFile, 'utf8')).toBe(before);
  });

  it('a sensitive site needs the same acknowledgement as an import; without it nothing is read or changed', async () => {
    await importOriginal(['github.com', 'chase.com']);
    grantBrowserSecret('chase.com', 'always', { vaultFile, grantsFile });
    expect(listBrowserSecrets({ vaultFile, grantsFile }).find((r) => r.site === 'chase.com')!.sensitive).toBe(true);
    expect(listBrowserSecrets({ vaultFile, grantsFile }).find((r) => r.site === 'github.com')!.sensitive).toBeUndefined();
    browserHolds([{ host: '.chase.com', name: 'bank', value: 'NEW-BANK', exp: 2_000_000_000 }]);
    const before = fs.readFileSync(vaultFile, 'utf8');
    let calls = 0;
    await expect(refreshBrowserSecret('chase.com', { ...base(), now: T1, getPassword: () => { calls++; return 'peanuts'; } })).rejects.toThrow(/sensitive site.*--sensitive/);
    expect(calls).toBe(0);                                       // refused BEFORE any decrypt
    expect(fs.readFileSync(vaultFile, 'utf8')).toBe(before);
    const ok = await refreshBrowserSecret('chase.com', { ...base(), now: T1, allowSensitive: true });
    expect(ok).toMatchObject({ status: 'refreshed', site: 'chase.com', cookies: 1 });
    expect(values('chase.com')).toEqual({ bank: 'NEW-BANK' });
    expect(listBrowserSecrets({ vaultFile, grantsFile }).find((r) => r.site === 'chase.com')!.grant).toBe('always');
  });

  it('nothing is replaced when the browser has no cookies for the site, or none can be decrypted: entry and grant stay exactly as they were', async () => {
    await importOriginal();
    grantBrowserSecret('github.com', 'always', { vaultFile, grantsFile });
    const vaultBefore = fs.readFileSync(vaultFile, 'utf8'); const grantsBefore = fs.readFileSync(grantsFile, 'utf8');
    browserHolds([{ host: '.example.org', name: 'other', value: 'X', exp: 2_000_000_000 }]);   // the user signed out and the cookies are gone
    await expect(refreshBrowserSecret('github.com', { ...base(), now: T1 })).rejects.toThrow(/no cookies for github\.com in chrome:Default/);
    browserHolds([{ host: '.github.com', name: 'user_session', value: 'NEW', exp: 2_000_000_000 }]);
    await expect(refreshBrowserSecret('github.com', { ...base(), now: T1, getPassword: () => 'wrong-password' })).rejects.toThrow(/could be decrypted/);
    expect(fs.readFileSync(vaultFile, 'utf8')).toBe(vaultBefore);
    expect(fs.readFileSync(grantsFile, 'utf8')).toBe(grantsBefore);
    expect(values()).toEqual({ user_session: 'OLD-SESSION-VALUE', logged_in: 'OLD-FLAG' });
  });

  it('a source that is not on this machine asks for a profile (nothing read); naming one refreshes and records it as the new source', async () => {
    browserHolds([{ host: '.github.com', name: 'user_session', value: 'OLD-SESSION-VALUE', exp: 1_900_000_000 }], 'Profile 1');
    await importChromeSites(profiles().find((p) => p.profile === 'Profile 1')!, ['github.com'], { platform: 'linux', vaultFile, env, getPassword: () => 'peanuts', now: T0 });
    expect(listSites(vaultFile)[0]!.source).toBe('chrome:Profile 1');
    grantBrowserSecret('github.com', 'always', { vaultFile, grantsFile });
    // the Profile 1 directory is gone; Default is all there is
    fs.rmSync(path.join(home, '.config', 'google-chrome', 'Profile 1'), { recursive: true, force: true });
    browserHolds([{ host: '.github.com', name: 'user_session', value: 'DEFAULT-VALUE', exp: 2_000_000_000 }]);
    const before = fs.readFileSync(vaultFile, 'utf8');
    const ask = await refreshBrowserSecret('github.com', { ...base(), now: T1 });
    expect(ask).toMatchObject({ status: 'needs-profile', site: 'github.com', recorded: 'chrome:Profile 1' });
    expect(ask.status === 'needs-profile' && ask.reason).toMatch(/was not found on this machine/);
    expect(fs.readFileSync(vaultFile, 'utf8')).toBe(before);
    const chosen = profiles().find((p) => p.profile === 'Default')!;
    const r = await refreshBrowserSecret('github.com', { ...base(), now: T1, profile: chosen });
    expect(r).toMatchObject({ status: 'refreshed', profile: 'chrome:Default' });
    expect(listSites(vaultFile)[0]!.source).toBe('chrome:Default');   // recorded once: the next refresh needs no question
    expect(values()).toEqual({ user_session: 'DEFAULT-VALUE' });
    expect(listBrowserSecrets({ vaultFile, grantsFile })[0]!.grant).toBe('always');
    expect((await refreshBrowserSecret('github.com', { ...base(), now: T1 + 1000 })).status).toBe('refreshed');
  });

  it('no browser profile at all, or a source that was never recorded: needs-profile, not a crash', async () => {
    putSite({ site: 'github.com', source: '', importedAt: T0, cookies: [{ name: 'a', value: 'V', domain: 'github.com', path: '/', secure: true, httpOnly: true }] }, vaultFile, env);
    const none = await refreshBrowserSecret('github.com', { ...base(), profiles: [] });
    expect(none).toMatchObject({ status: 'needs-profile', recorded: '' });
    expect(none.status === 'needs-profile' && none.reason).toMatch(/no browser profile/);
    const unrecorded = await refreshBrowserSecret('github.com', base());
    expect(unrecorded.status === 'needs-profile' && unrecorded.reason).toMatch(/not recorded/);
  });

  it('web storage saved with the entry survives the replacement of its cookies', async () => {
    putSite({ site: 'github.com', source: 'chrome:Default', importedAt: T0, storage: { theme: 'STORED-THEME' },
      cookies: [{ name: 'user_session', value: 'OLD-SESSION-VALUE', domain: '.github.com', path: '/', secure: true, httpOnly: true }] }, vaultFile, env);
    setGrant('github.com', T0, T0, grantsFile);
    await refreshBrowserSecret('github.com', { ...base(), now: T1 });
    const e = getSiteForRelease('github.com', vaultFile, env);
    expect(e.storage).toEqual({ theme: 'STORED-THEME' });
    expect(e.cookies.map((c) => c.name).sort()).toEqual(['logged_in', 'user_session']);   // the cookies come from the browser
    expect(e.importedAt).toBe(T1);
  });

  it('a browser that still holds expired cookies reads as expired after the refresh (the person has to sign in again first)', async () => {
    await importOriginal();
    browserHolds([{ host: '.github.com', name: 'user_session', value: 'STALE', exp: 1_000_000_000 }]);   // 2001
    const r = await refreshBrowserSecret('github.com', { ...base(), now: T1 });
    expect(r.status === 'refreshed' && r.row.expired).toBe(true);
  });

  it("a refresh is always a newer entry than the one it replaces, even with a clock that did not move", async () => {
    await importOriginal();
    grantBrowserSecret('github.com', 'always', { vaultFile, grantsFile });
    const r = await refreshBrowserSecret('github.com', { ...base(), now: T0 });   // same instant as the import
    expect(r.status).toBe('refreshed');
    expect(listSites(vaultFile)[0]!.importedAt).toBe(T0 + 1);
    expect(listBrowserSecrets({ vaultFile, grantsFile })[0]!.grant).toBe('always');
  });
});
