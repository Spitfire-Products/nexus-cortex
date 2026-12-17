/**
 * sessionBrowserSecrets — the library behind `cortex browser-secrets` and the TUIs' /sessions menu (vault tasks T3 + T4).
 *
 * Operations, all METADATA ONLY:
 *   listBrowserSecrets()          → per site: site, cookieCount, importedAt, expiresAt?, expired, grant ('none' | 'session' | 'always')
 *   grantBrowserSecret(site, s)   → 'always' (standing, bound to the CURRENT vault entry), 'session' (this process + this session only),
 *                                   'none' (clears both). The person at the menu IS the consent — this is how a site is granted ahead of a
 *                                   scheduled task (the floor then loads it with nobody asked; operator 11-14).
 *   revokeBrowserSecret(site)     → removes the vault entry AND every grant
 *   refreshBrowserSecret(site)    → a saved site whose session was rolled (or is expiring): re-read its cookies from the browser profile it was
 *                                   imported from and REPLACE the stored ones, keeping the site and its grant (an import makes every older grant
 *                                   stale; a refresh is the same read with the grant carried over to the new entry). Counts only.
 *
 * A cookie value, a storage value or any other secret never appears in a return value, in a thrown error or in a log line: these read
 * `listSites()` (the plaintext metadata the store keeps outside the encrypted payload) and the grant file (mode + time). All but refresh
 * need no vault key, so they work locked; refresh reads a browser (its own Safe Storage consent) and writes the vault, so it needs the key.
 *
 * 'session' grants live in PROCESS MEMORY and are bound to a session id (sessionRelease.ts). A caller in the agent process (the TUI menu)
 * passes its session id; a separate CLI process cannot see or make one, so it reports and grants 'none' / 'always' only.
 */
import { listSites, sessionVaultPath, type SiteSummary } from './sessionVault.js';
import {
  readGrantForSite, grantsPath, setGrant, clearGrant, revokeSessionSite, hasSessionGrant, addSessionGrant, clearSessionGrantsForSite, expiryState,
  type RevokeResult,
} from './sessionRelease.js';
import { findChromeProfiles, importChromeSites, isSensitiveSite, profileForSource, type ChromeProfile, type ImportOptions } from './sessionImport.js';

export type BrowserSecretGrant = 'none' | 'session' | 'always';
export interface BrowserSecretRow {
  site: string; cookieCount: number; importedAt: number; expiresAt?: number; expired: boolean; grant: BrowserSecretGrant;
  /** within SESSION_EXPIRY_WARN_DAYS of its latest real cookie expiry (operator 11-16 early warning) */
  expiringSoon: boolean;
  /** last write-back of the browser's refreshed cookies (epoch ms) */
  refreshedAt?: number;
  /** present (true) only for a site flagged sensitive (banking, email/identity, government, health, payments, passwords): importing or refreshing it needs an explicit acknowledgement */
  sensitive?: boolean;
}
export interface BrowserSecretsOptions {
  vaultFile?: string; grantsFile?: string; env?: NodeJS.ProcessEnv;
  /** The agent session the caller runs in — needed to see or make a 'session' grant (TUI menu). */
  sessionId?: string;
  /** Clock seam (tests). */
  now?: number;
}

function rowFor(s: SiteSummary, opts: BrowserSecretsOptions): BrowserSecretRow {
  const g = readGrantForSite(s.site, opts.grantsFile ?? grantsPath());
  const always = g?.mode === 'always' && g.importedAt === s.importedAt;   // a grant for an older import is stale: not reported as a grant
  const session = !always && hasSessionGrant(s.site, s.importedAt, opts.sessionId);
  const now = opts.now ?? Date.now();
  const row: BrowserSecretRow = {
    site: s.site, cookieCount: s.cookieCount, importedAt: s.importedAt,
    expired: typeof s.expiresAt === 'number' && s.expiresAt > 0 && s.expiresAt * 1000 < now,
    expiringSoon: expiryState(s.expiresAt, now) === 'expiring',
    grant: always ? 'always' : session ? 'session' : 'none',
  };
  if (typeof s.expiresAt === 'number') row.expiresAt = s.expiresAt;
  if (typeof s.refreshedAt === 'number') row.refreshedAt = s.refreshedAt;
  if (isSensitiveSite(s.site)) row.sensitive = true;
  return row;
}

/** What is stored, per site. Metadata only — never a cookie or a storage value. */
export function listBrowserSecrets(opts: BrowserSecretsOptions = {}): BrowserSecretRow[] {
  return listSites(opts.vaultFile ?? sessionVaultPath()).map((s) => rowFor(s, opts));
}

/**
 * Set a site's grant from a person at the menu or the CLI. Refuses a site that is not in the vault (there is nothing to grant), and
 * refuses 'session' without a sessionId (it could never be honoured — fail closed, never silently 'always').
 */
export function grantBrowserSecret(site: string, scope: BrowserSecretGrant, opts: BrowserSecretsOptions = {}): BrowserSecretRow {
  const key = String(site ?? '').trim().toLowerCase();
  const entry = listSites(opts.vaultFile ?? sessionVaultPath()).find((x) => x.site === key);
  if (!entry) throw new Error(`no saved sign-in for ${key || '(empty site)'} — import one first`);
  const grantsFile = opts.grantsFile ?? grantsPath();
  if (scope === 'always') {
    clearSessionGrantsForSite(key);
    setGrant(key, opts.now ?? Date.now(), entry.importedAt, grantsFile);
  } else if (scope === 'session') {
    if (!opts.sessionId || !opts.sessionId.trim()) throw new Error('a "this session" grant needs the running agent session (use the TUI /sessions menu)');
    clearGrant(key, grantsFile);
    addSessionGrant(key, entry.importedAt, opts.sessionId);
  } else if (scope === 'none') {
    clearGrant(key, grantsFile);
    clearSessionGrantsForSite(key);
  } else {
    throw new Error(`unknown grant "${String(scope)}": use always, session or none`);
  }
  return rowFor(entry, opts);
}

/** Remove a site completely: vault entry + every grant. Prints nothing, returns only what was removed (booleans, never values). */
export async function revokeBrowserSecret(site: string, opts: BrowserSecretsOptions = {}): Promise<RevokeResult> {
  return revokeSessionSite(site, {
    ...(opts.vaultFile !== undefined ? { vaultFile: opts.vaultFile } : {}),
    ...(opts.grantsFile !== undefined ? { grantsFile: opts.grantsFile } : {}),
  });
}

// ── refresh (operator 12-17: a credential was rolled — re-read the site without a full import and without losing its grant) ───────────────

export interface RefreshBrowserSecretOptions extends BrowserSecretsOptions {
  /** The person's explicit acknowledgement for a sensitive site (the CLI's --sensitive, the menu's "y"). Same rule as an import. */
  allowSensitive?: boolean;
  /** The profile to read. Needed only when the recorded source cannot be found (asked once); the entry then records THIS profile as its source. */
  profile?: ChromeProfile;
  /** Test seams: the profiles on this machine, the platform and the browser's Safe Storage password. */
  profiles?: readonly ChromeProfile[];
  platform?: ImportOptions['platform'];
  getPassword?: ImportOptions['getPassword'];
}

export type RefreshBrowserSecretResult =
  | { status: 'refreshed'; site: string; cookies: number; skipped: number; profile: string; /** the row as listBrowserSecrets reports it now */ row: BrowserSecretRow }
  /** the profile the entry was imported from is not on this machine (or was never recorded): nothing was read or changed — pass `profile` */
  | { status: 'needs-profile'; site: string; recorded: string; reason: string };

/**
 * Re-read ONE saved site's cookies from the browser profile it was imported from and replace the stored cookies with them. The site and its
 * standing grant stay: an 'always' grant is moved onto the new entry (same grant time), and a 'this session' grant of the calling session
 * likewise; no grant stays none. importedAt / expiresAt are those of the new read, and a refreshedAt from an earlier write-back is gone with
 * the old entry. Nothing is changed unless cookies were actually read: an unknown site, a sensitive site without `allowSensitive`, a profile
 * without the site, or cookies that cannot be decrypted all throw (or return needs-profile) with the vault exactly as it was.
 *
 * The recorded source is only matched against the profiles this machine reports (profileForSource), never used as a path, and only the named
 * site is decrypted. Returns counts and labels only — never a value.
 */
export async function refreshBrowserSecret(site: string, opts: RefreshBrowserSecretOptions = {}): Promise<RefreshBrowserSecretResult> {
  const key = String(site ?? '').trim().toLowerCase();
  const vaultFile = opts.vaultFile ?? sessionVaultPath();
  const grantsFile = opts.grantsFile ?? grantsPath();
  const entry = listSites(vaultFile).find((x) => x.site === key);
  if (!entry) throw new Error(`no saved sign-in for ${key || '(empty site)'} — import one first`);
  if (isSensitiveSite(key) && !opts.allowSensitive) {
    throw new Error(`${key} is a sensitive site (banking, payments, email/identity, government, health, passwords) — refreshing it needs the same acknowledgement as importing it (--sensitive)`);
  }
  let profile = opts.profile;
  if (!profile) {
    const found = opts.profiles ?? findChromeProfiles();
    profile = profileForSource(entry.source, found);
    if (!profile) {
      return { status: 'needs-profile', site: key, recorded: entry.source, reason: found.length
        ? `the browser profile it was imported from (${entry.source || 'not recorded'}) was not found on this machine`
        : 'no browser profile with a cookie database was found on this machine' };
    }
  }
  const before = rowFor(entry, opts);   // the grant as it reads NOW (a stale one reads none and stays stale)
  const now = Math.max(opts.now ?? Date.now(), entry.importedAt + 1);   // a refresh is always a newer entry than the one it replaces
  const res = await importChromeSites(profile, [key], {
    allowSensitive: !!opts.allowSensitive, carryStorage: true, vaultFile, env: opts.env ?? process.env, now,
    ...(opts.platform ? { platform: opts.platform } : {}), ...(opts.getPassword ? { getPassword: opts.getPassword } : {}),
  });
  const done = res.imported[0];
  if (!done) throw new Error(res.refused[0]?.reason ?? `nothing was read for ${key} from ${profile.source}`);
  const fresh = listSites(vaultFile).find((x) => x.site === key);
  if (!fresh) throw new Error(`the saved sign-in for ${key} could not be read back after the refresh`);
  if (before.grant === 'always') setGrant(key, readGrantForSite(key, grantsFile)?.at ?? now, fresh.importedAt, grantsFile);
  else if (before.grant === 'session') addSessionGrant(key, fresh.importedAt, opts.sessionId);
  return { status: 'refreshed', site: key, cookies: done.cookies, skipped: done.skipped, profile: res.profile, row: rowFor(fresh, opts) };
}
