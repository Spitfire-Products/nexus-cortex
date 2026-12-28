/**
 * secretsVault — the encrypted secrets store for nexus-cortex (plan: docs/SECRETS_VAULT_PLAN.md, operator 2026-11-02).
 *
 * File `~/.cortex/secrets.enc` (owner-only). Each value is encrypted in the SAME format as the Nexus Terminal SPA's SECRETS store
 * (nexus-terminal/services/secrets/crypto.ts): PBKDF2-SHA256 100k (salt `nexus-secrets-v1-<id>`) → AES-256-GCM, 12-byte IV,
 * 16-byte tag, `{ iv, ciphertext, tag, version }` in base64 — so one format serves both surfaces. Node's synchronous crypto is used
 * here (byte-compatible with the SPA's Web Crypto) because `bootstrapEnv` is synchronous.
 *
 * Unlock — NEVER blocks a headless run (nexus-cortex is mostly driven by other agents):
 *   1. CORTEX_SECRETS_KEY (the master secret) or CORTEX_SECRETS_KEY_FILE (a file holding it) — how orchestrators pass it, like Replit
 *   2. the OS keychain through each system's own CLI (no native add-ons): macOS `security`, Linux `secret-tool` (Secret Service)
 *   3. ~/.cortex/vault.key — owner-only, written by `cortex secrets init` when the machine has no keychain (headless VM / container)
 *   4. a passphrase — only when a person is at a terminal, asked by the interactive commands (never here)
 *   5. otherwise: no vault this run (status reported once; nothing hangs, nothing exits)
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import os from 'os';
import { forgetSecretReminder } from './secretReminders.js';   // used only inside set(): the two modules import each other

/** Same rule as SettingsLoader.getGlobalConfigDir (kept local: SettingsLoader imports this module). */
const getGlobalConfigDir = (): string => path.join(process.env.CORTEX_HOME || os.homedir() || process.cwd(), '.cortex');

export const VAULT_FILE = 'secrets.enc';
export const VAULT_ID = 'cortex-local';                 // the SPA derives per user id; the harness vault is per machine user
// The SPA's own parameters (synced copy of nexus-terminal/services/secrets/types.ts) — one source for both surfaces.
import { PBKDF2_ITERATIONS, ENCRYPTION_VERSION } from './spaSecretTypes.js';
export { PBKDF2_ITERATIONS, ENCRYPTION_VERSION };
const KEYCHAIN_SERVICE = 'nexus-cortex-vault';
const KEYCHAIN_ACCOUNT = 'master';
const CHECK_PLAINTEXT = 'nexus-cortex-vault-ok';

export interface EncryptedSecret { iv: string; ciphertext: string; tag: string; version: number }
export interface VaultEntry {
  enc: EncryptedSecret; provider?: string; type?: string; category?: string; note?: string; updatedAt: number;
  /** When the key stops being good (Unix ms, the end of a local calendar day; absent = never). Clear text: a name and a date. */
  expiresAt?: number;
  /** Remind this many days before `expiresAt` (absent = no reminder). */
  remindDays?: number;
}
/**
 * `set()` metadata. A field left out keeps what is stored. For the two date fields null removes; and a date belongs to a value: a value that
 * differs from the stored one, with `expiresAt` left out, removes the stored date and reminder.
 */
export type VaultSetMeta = Omit<VaultEntry, 'enc' | 'updatedAt' | 'expiresAt' | 'remindDays'> & { expiresAt?: number | null; remindDays?: number | null };
/** What `set()` reports: `expiryRemoved` = the old date (Unix ms) that went with the old value; `reminderNotStored` = the reminder asked for in that call, which has no date left to hang on. */
export interface VaultSetResult { expiryRemoved?: number; reminderNotStored?: number }
export interface VaultBinding { secret: string; envVar: string; scope: 'global' | 'tool'; tool?: string }
export interface VaultFile { version: 1; id: string; check: EncryptedSecret; secrets: Record<string, VaultEntry>; bindings: VaultBinding[] }
export type UnlockSource = 'env' | 'env-file' | 'keychain' | 'key-file' | 'passphrase';
export interface VaultStatus { exists: boolean; unlocked: boolean; source?: UnlockSource; count?: number; error?: string; path: string }

export const vaultPath = (): string => path.join(getGlobalConfigDir(), VAULT_FILE);
/** Where `cortex secrets init` keeps the key when the machine has no keychain (headless VM / container): owner-only, beside the vault. */
export const vaultKeyFilePath = (): string => path.join(getGlobalConfigDir(), 'vault.key');

// ── crypto (SPA-compatible) ─────────────────────────────────────────────────
export function deriveKey(master: string, id = VAULT_ID): Buffer {
  return crypto.pbkdf2Sync(Buffer.from(master, 'utf8'), Buffer.from(`nexus-secrets-v1-${id}`, 'utf8'), PBKDF2_ITERATIONS, 32, 'sha256');
}
export function encryptValue(key: Buffer, plaintext: string): EncryptedSecret {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return { iv: iv.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: c.getAuthTag().toString('base64'), version: ENCRYPTION_VERSION };
}
export function decryptValue(key: Buffer, e: EncryptedSecret): string {
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(e.iv, 'base64'));
  d.setAuthTag(Buffer.from(e.tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(e.ciphertext, 'base64')), d.final()]).toString('utf8');
}

// ── the master secret ───────────────────────────────────────────────────────
function keychainGet(): string | null {
  try {
    if (process.platform === 'darwin') return execFileSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).toString().trim() || null;
    if (process.platform === 'linux') return execFileSync('secret-tool', ['lookup', 'service', KEYCHAIN_SERVICE, 'account', KEYCHAIN_ACCOUNT], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).toString().trim() || null;
  } catch { /* no keychain / no entry / locked — next source */ }
  return null;
}
/** Store the master secret in the OS keychain. Returns false when no usable keychain exists (headless VM, container). */
export function keychainSet(master: string): boolean {
  try {
    if (process.platform === 'darwin') { execFileSync('security', ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w', master], { stdio: 'ignore', timeout: 5000 }); return true; }
    if (process.platform === 'linux') { execFileSync('secret-tool', ['store', '--label=nexus-cortex secrets vault', 'service', KEYCHAIN_SERVICE, 'account', KEYCHAIN_ACCOUNT], { input: master, stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000 }); return true; }
  } catch { /* no keychain */ }
  return false;
}
/** The master secret from the non-interactive sources, in order. Never prompts. */
export function resolveMasterSecret(env: NodeJS.ProcessEnv = process.env): { master: string; source: UnlockSource } | null {
  if (env.CORTEX_SECRETS_KEY?.trim()) return { master: env.CORTEX_SECRETS_KEY.trim(), source: 'env' };
  if (env.CORTEX_SECRETS_KEY_FILE?.trim()) { try { const v = fs.readFileSync(env.CORTEX_SECRETS_KEY_FILE.trim(), 'utf8').trim(); if (v) return { master: v, source: 'env-file' }; } catch { /* unreadable → next */ } }
  const k = keychainGet(); if (k) return { master: k, source: 'keychain' };
  // No keychain on this machine: the owner-only key file `init` wrote (zero-friction default for headless VMs).
  try { const v = fs.readFileSync(vaultKeyFilePath(), 'utf8').trim(); if (v) return { master: v, source: 'key-file' }; } catch { /* none */ }
  return null;
}
export const newMasterSecret = (): string => crypto.randomBytes(32).toString('base64url');

// ── the vault file ──────────────────────────────────────────────────────────
export function readVaultFile(file = vaultPath()): VaultFile | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as VaultFile; } catch { return null; }
}
export function writeVaultFile(v: VaultFile, file = vaultPath()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 1), { mode: 0o600 });
  // 2026-11-12 (operator: an update must never remove or overwrite the vault): keep the previous version as <vault>.bak before replacing it
  try { if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`), fs.chmodSync(`${file}.bak`, 0o600); } catch { /* best effort */ }
  fs.renameSync(tmp, file);   // atomic replace — a crash never leaves a half-written vault
}
/** Create a NEW vault. Never replaces an existing one: the file is linked into place, which fails atomically when it exists. */
export function createVault(master: string, file = vaultPath()): VaultFile {
  if (fs.existsSync(file)) throw new Error(`a vault already exists at ${file} — refusing to overwrite it`);
  const v: VaultFile = { version: 1, id: VAULT_ID, check: encryptValue(deriveKey(master), CHECK_PLAINTEXT), secrets: {}, bindings: [] };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.new`;
  fs.writeFileSync(tmp, JSON.stringify(v, null, 1), { mode: 0o600 });
  try { fs.linkSync(tmp, file); }
  catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') throw new Error(`a vault already exists at ${file} — refusing to overwrite it`);
    // filesystems without hard links: exclusive create ('wx' fails when the file exists)
    try { fs.writeFileSync(file, JSON.stringify(v, null, 1), { mode: 0o600, flag: 'wx' }); }
    catch (e2) { if ((e2 as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`a vault already exists at ${file} — refusing to overwrite it`); throw e2; }
  }
  finally { try { fs.unlinkSync(tmp); } catch { /* gone */ } }
  return v;
}

/** The two date keys an entry gets: only when set, so an entry without them looks as it always did. */
function expiryFields(prev: VaultEntry | undefined, expiresAt: number | null | undefined, remindDays: number | null | undefined): { expiresAt?: number; remindDays?: number } {
  const date = expiresAt === undefined ? prev?.expiresAt : expiresAt ?? undefined;
  const days = remindDays === undefined ? prev?.remindDays : remindDays ?? undefined;
  if (date === undefined) return {};
  return days === undefined ? { expiresAt: date } : { expiresAt: date, remindDays: days };
}

/** An open vault: values are decrypted only on request and never logged. */
export class Vault {
  private constructor(private readonly key: Buffer, private data: VaultFile, readonly file: string, readonly source: UnlockSource) {}
  static open(master: string, source: UnlockSource, file = vaultPath()): Vault {
    const data = readVaultFile(file); if (!data) throw new Error(`no vault at ${file}`);
    const key = deriveKey(master, data.id);
    try { if (decryptValue(key, data.check) !== CHECK_PLAINTEXT) throw new Error('bad check'); } catch { throw new Error('wrong vault key'); }
    return new Vault(key, data, file, source);
  }
  names(): string[] { return Object.keys(this.data.secrets).sort(); }
  meta(name: string): Omit<VaultEntry, 'enc'> | null { const e = this.data.secrets[name]; if (!e) return null; const { enc: _enc, ...m } = e; return m; }
  get(name: string): string | null { const e = this.data.secrets[name]; return e ? decryptValue(this.key, e.enc) : null; }
  /** True when the stored entry holds exactly this value (an entry that cannot be read counts as different). */
  private holds(entry: VaultEntry, value: string): boolean {
    try { return decryptValue(this.key, entry.enc) === value; } catch { return false; }
  }
  set(name: string, value: string, meta: VaultSetMeta = {}): VaultSetResult {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('secret names are environment-variable style: letters, digits, _');
    const prev = this.data.secrets[name];
    const { expiresAt, remindDays, ...rest } = meta;
    // an option a caller passes as undefined was not given: it must not overwrite the stored one
    const given = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as typeof rest;
    // a new value with no date named: the old value's date and reminder go with it (none is carried over)
    const newValue = !!prev && expiresAt === undefined && !this.holds(prev, value);
    const removed = newValue ? prev.expiresAt : undefined;
    const dates = expiryFields(newValue ? undefined : prev, expiresAt, remindDays);
    this.data.secrets[name] = { ...(prev ? { provider: prev.provider, type: prev.type, category: prev.category, note: prev.note } : {}), ...given, ...dates, enc: encryptValue(this.key, value), updatedAt: Date.now() };
    writeVaultFile(this.data, this.file);
    if (removed === undefined) return {};
    forgetSecretReminder(name, { vaultFile: this.file });
    return { expiryRemoved: removed, ...(typeof remindDays === 'number' ? { reminderNotStored: remindDays } : {}) };
  }
  /**
   * Change ONLY the expiry date and the reminder of a stored secret: the encrypted entry and `updatedAt` (the value's date) stay as
   * they are. Left out = keep, null = remove; no date means no reminder. Returns false, and writes nothing, when nothing changes.
   */
  setExpiry(name: string, expiresAt?: number | null, remindDays?: number | null): boolean {
    const prev = this.data.secrets[name];
    if (!prev) throw new Error(`no secret ${name}`);
    const { expiresAt: oldExpires, remindDays: oldRemind, ...rest } = prev;
    const next = expiryFields(prev, expiresAt, remindDays);
    if (next.expiresAt === oldExpires && next.remindDays === oldRemind) return false;
    this.data.secrets[name] = { ...rest, ...next };
    writeVaultFile(this.data, this.file);
    return true;
  }
  delete(name: string): boolean { if (!this.data.secrets[name]) return false; delete this.data.secrets[name]; this.data.bindings = this.data.bindings.filter((b) => b.secret !== name); writeVaultFile(this.data, this.file); return true; }
  bindings(): VaultBinding[] { return [...this.data.bindings]; }
  bind(b: VaultBinding): void { if (!this.data.secrets[b.secret]) throw new Error(`no secret ${b.secret}`); this.data.bindings = [...this.data.bindings.filter((x) => !(x.envVar === b.envVar && x.tool === b.tool)), b]; writeVaultFile(this.data, this.file); }
  unbind(envVar: string, tool?: string): void { this.data.bindings = this.data.bindings.filter((x) => !(x.envVar === envVar && x.tool === tool)); writeVaultFile(this.data, this.file); }
  /** Every value, for output masking only (never for display). */
  allValues(): Array<{ name: string; value: string }> { return this.names().map((name) => ({ name, value: this.get(name)! })).filter((x) => x.value.length >= 6); }
}

/** Open the vault from the non-interactive sources, or report why not. */
export function openVaultNonInteractive(env: NodeJS.ProcessEnv = process.env, file = vaultPath()): { vault: Vault | null; status: VaultStatus } {
  const exists = fs.existsSync(file);
  if (!exists) return { vault: null, status: { exists: false, unlocked: false, path: file } };
  const m = resolveMasterSecret(env);
  if (!m) return { vault: null, status: { exists: true, unlocked: false, path: file, error: 'locked: set CORTEX_SECRETS_KEY (or CORTEX_SECRETS_KEY_FILE), or unlock with `cortex secrets unlock`' } };
  try { const vault = Vault.open(m.master, m.source, file); return { vault, status: { exists: true, unlocked: true, source: m.source, count: vault.names().length, path: file } }; }
  catch (e) { return { vault: null, status: { exists: true, unlocked: false, path: file, error: String((e as Error).message) } }; }
}

/** STARTUP: put the vault's secrets into `env` without overriding what is already set (real env > vault > .env files). Never throws. */
export function loadVaultIntoEnv(env: NodeJS.ProcessEnv = process.env): VaultStatus {
  try {
    const { vault, status } = openVaultNonInteractive(env);
    if (!vault) return status;
    let loaded = 0; const injected: string[] = [];
    for (const name of vault.names()) if (env[name] === undefined || env[name] === '') { env[name] = vault.get(name)!; loaded++; injected.push(name); }
    if (env === process.env) recordVaultSession(vault, injected, env);
    return { ...status, count: loaded };
  } catch (e) { return { exists: true, unlocked: false, path: vaultPath(), error: String((e as Error).message) }; }
}

/** Replace any stored secret value appearing in `text` with «secret:NAME» — applied to tool output before the model sees it. */
export function maskSecrets(text: string, values: Array<{ name: string; value: string }>): string {
  let out = text;
  for (const { name, value } of [...values].sort((a, b) => b.value.length - a.value.length)) {
    if (!value || value.length < 6) continue;
    for (const form of [value, Buffer.from(value).toString('base64'), encodeURIComponent(value)]) if (form && out.includes(form)) out = out.split(form).join(`«secret:${name}»`);
  }
  return out;
}

/** Create the vault the zero-friction way (shared by `cortex secrets init` and the /secrets dialogs): the key already given
 *  (CORTEX_SECRETS_KEY / _FILE), else a new random key kept in the OS keychain, else in the owner-only key file beside the vault. */
export function initVaultDefault(env: NodeJS.ProcessEnv = process.env): { where: UnlockSource; path: string; hint: string } {
  if (fs.existsSync(vaultPath())) throw new Error(`a vault already exists at ${vaultPath()}`);
  const given = resolveMasterSecret(env);
  let master: string; let where: UnlockSource;
  // reuse ANY key that already exists (env, key file, keychain entry) — never replace a stored key with a new one (2026-11-12)
  if (given && given.source !== 'passphrase') { master = given.master; where = given.source; }
  else {
    master = newMasterSecret();
    if (keychainSet(master)) where = 'keychain';
    else { fs.mkdirSync(path.dirname(vaultKeyFilePath()), { recursive: true, mode: 0o700 }); fs.writeFileSync(vaultKeyFilePath(), master + '\n', { mode: 0o600 }); where = 'key-file'; }
  }
  createVault(master);
  const hint = where === 'key-file' ? `key in ${vaultKeyFilePath()} (owner-only; no keychain on this machine) — for stronger separation move it and pass CORTEX_SECRETS_KEY_FILE`
    : where === 'keychain' ? 'key in the OS keychain; unlocks automatically for this user' : `key from ${where === 'env' ? 'CORTEX_SECRETS_KEY' : 'CORTEX_SECRETS_KEY_FILE'}`;
  return { where, path: vaultPath(), hint };
}

// ── Phase 2: what tool processes see, and what the model sees (docs/SECRETS_VAULT_PLAN.md) ─────────────────────────────────────────
// The harness keeps the vault's keys in its own environment (providers read process.env). Processes that run MODEL-CHOSEN code (the
// shell, code execution, tmux, the terminal sandbox, artifacts, git/gh) get toolChildEnv() instead: the vault keys the startup loaded
// are removed (real environment variables stay — a Replit secret is the user's own choice), so are the vault unlock variables, and
// only the BOUND secrets are added (`cortex secrets bind NAME ENV_VAR [--tool T]`). Every tool result is passed through
// maskSecretText() before the model or the screen sees it, which also catches a value that reached output any other way. Both are
// no-ops when no vault was unlocked at startup.

interface VaultSession { injected: Map<string, string>; mask: Array<{ name: string; value: string }>; bindings: Array<VaultBinding & { value: string }>; file: string; mtimeMs: number }
let session: VaultSession | null = null;

function recordVaultSession(vault: Vault, injected: string[], env: NodeJS.ProcessEnv): void {
  const m = resolveMasterSecret(env);
  const values = new Map(vault.names().map((n) => [n, vault.get(n)!] as const));
  // bootstrapEnv runs more than once per process (entry point + OrchestratorFactory, per request in stateless mode); a later run finds
  // the vault keys already set and injects nothing — keep what earlier runs injected or the tool-env filter would forget them.
  const names = new Set([...(session?.injected.keys() ?? []), ...injected].filter((n) => values.has(n)));
  session = {
    injected: new Map([...names].map((n) => [n, values.get(n)!] as const)),
    mask: [...vault.allValues(), ...(m ? [{ name: 'CORTEX_SECRETS_KEY', value: m.master }] : [])],
    bindings: vault.bindings().filter((b) => values.has(b.secret)).map((b) => ({ ...b, value: values.get(b.secret)! })),
    file: vault.file, mtimeMs: safeMtime(vault.file),
  };
}

const safeMtime = (f: string): number => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };

/** The session, re-read when the vault file changed (a /secrets edit or `cortex secrets set` during the session). */
function currentSession(): VaultSession | null {
  if (!session || safeMtime(session.file) === session.mtimeMs) return session;
  try {
    const m = resolveMasterSecret(process.env); if (!m) return session;
    const vault = Vault.open(m.master, m.source, session.file);
    // Names the startup injected stay "injected" (their process.env value may now be stale — still the vault's, never the user's).
    recordVaultSession(vault, [...session.injected.keys()], process.env);
  } catch { /* keep the previous session */ }
  return session;
}

/** Environment for a process that runs model-chosen code. `tool` selects tool-scoped bindings (e.g. 'Bash'). Always returns an object. */
export function toolChildEnv(base: NodeJS.ProcessEnv = process.env, tool?: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base };
  // Sub-agent nesting guard (2026-11-12, operator "fix the sub-agent nesting gap"): every process a tool starts carries the depth of the
  // agent that started it, so a `cortex` CLI launched from an agent's Bash refuses to start ANOTHER agent (bin/cortex.js) — the bounded
  // Task/Browse spawners (SubAgentProcessManager, HerdrSubAgentRunner) launch agent-mode.js directly and are unaffected. A separate var,
  // not CORTEX_AGENT_DEPTH itself, so test suites an agent runs through Bash see the env they expect.
  { const n = parseInt(base.CORTEX_AGENT_DEPTH ?? '', 10); out.CORTEX_TOOL_PARENT_DEPTH = String(Number.isFinite(n) && n >= 0 ? n : base.CORTEX_AGENT_MODE === 'true' ? 1 : 0); }
  const s = currentSession();
  if (!s) return out;
  for (const [name, value] of s.injected) if (out[name] === value) delete out[name];
  delete out.CORTEX_SECRETS_KEY; delete out.CORTEX_SECRETS_KEY_FILE;
  for (const b of s.bindings) if (b.scope === 'global' || (tool && b.tool === tool)) out[b.envVar] = b.value;
  return out;
}

/** `base` WITHOUT the keys the startup copied in from the vault (a name whose value still equals the vault's) — i.e. the real environment,
 *  so a caller can add back exactly the keys it means to (`cortex secrets exec --only`). 2026-11-16: exec copied process.env AFTER bootstrap
 *  had loaded every vault key into it, so `--only A` still handed the child every key and the counter always said 0 injected. */
export function envWithoutVault(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base };
  const s = currentSession();
  if (s) for (const [name, value] of s.injected) if (out[name] === value) delete out[name];
  return out;
}

/** Replace every vault value (and the vault key) in `text` with «secret:NAME». Identity when no vault is unlocked. */
export function maskSecretText(text: string): string {
  const s = currentSession();
  return s && typeof text === 'string' && text ? maskSecrets(text, s.mask) : text;
}

/** maskSecretText over a batch of tool results (content strings only; everything else passes through). */
export function maskToolResults<T extends { content: unknown }>(results: T[]): T[] {
  if (!currentSession()) return results;
  return results.map((r) => (typeof r.content === 'string' ? { ...r, content: maskSecretText(r.content) } : r));
}

/** What the secrets-list tool reports: names, providers, bindings, and how the vault unlocked. Never values. */
export function describeVaultForAgent(): { unlocked: boolean; source?: string; secrets: Array<{ name: string; provider?: string; type?: string; boundAs: string[] }>; note: string } {
  const r = openVaultNonInteractive();
  if (!r.vault) return { unlocked: false, secrets: [], note: r.status.exists ? `vault locked (${r.status.error ?? 'no key'})` : 'no vault on this machine' };
  const v = r.vault;
  return {
    unlocked: true, source: r.status.source,
    secrets: v.names().map((name) => ({ name, provider: v.meta(name)?.provider, type: v.meta(name)?.type,
      boundAs: v.bindings().filter((b) => b.secret === name).map((b) => (b.tool ? `$${b.envVar} (tool ${b.tool})` : `$${b.envVar}`)) })),
    note: 'Values are never shown. A secret reaches your shell/tool processes only through a binding (the user runs `cortex secrets bind NAME ENV_VAR`); the harness itself already uses provider keys from the vault. Tool output shows a stored value as «secret:NAME».',
  };
}

// ── the agent's write path (SecretsSet tool, 2026-11-14) ──────────────────────────────────────────────────────────────────────────
// Operator: "if the agent is working with keys it should have a way to either add it to the encrypted secrets vault or the encrypted
// session vault and then it can be used from there without printing". The agent stores a key it obtained (a value it already holds, an
// env var of its own process, or a file a command wrote — the last two never put the value in the conversation); the vault is created
// with the zero-friction default when missing; the secret is bound as $NAME (or envVar) for tool processes by default and masked in every
// later tool result at once. The result reports the name, length and binding — never the value.

/** Env var names a binding may never take: they change how processes run, or belong to the vault/harness itself. */
const RESERVED_ENV = /^(PATH|HOME|USER|SHELL|PWD|TMPDIR|TERM|LANG|LC_[A-Z_]+|LD_[A-Z_]+|DYLD_[A-Z_]+|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|BASH_ENV|ENV|PROMPT_COMMAND|IFS|CORTEX_[A-Z0-9_]*)$/;

export interface AgentSecretInput { name: string; value?: string; fromEnv?: string; fromFile?: string; deleteFile?: boolean; bind?: boolean; envVar?: string; tool?: string; provider?: string; note?: string; overwrite?: boolean }
export interface AgentSecretResult { name: string; chars: number; created: boolean; replaced: boolean; boundAs?: string; boundTool?: string; source: 'value' | 'env' | 'file'; fileDeleted?: boolean; vaultPath: string; expiryRemoved?: number }

export function storeSecretForAgent(input: AgentSecretInput, opts: { keychain?: boolean; env?: NodeJS.ProcessEnv } = {}): AgentSecretResult {
  const env = opts.env ?? process.env;
  const name = String(input.name ?? '').trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('secret names are environment-variable style: letters, digits, _ (e.g. OPENAI_API_KEY)');
  const sources = [input.value !== undefined, !!input.fromEnv, !!input.fromFile].filter(Boolean).length;
  if (sources !== 1) throw new Error('give exactly one of value, from_env or from_file');
  const bind = input.bind !== false;
  const envVar = (input.envVar ?? name).trim();
  if (bind) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envVar)) throw new Error(`env_var ${envVar} is not a valid environment variable name`);
    if (RESERVED_ENV.test(envVar)) throw new Error(`env_var ${envVar} is reserved (it changes how processes run or belongs to the harness) — pick another name`);
  }
  let value: string; let source: AgentSecretResult['source'];
  if (input.value !== undefined) { value = String(input.value); source = 'value'; }
  else if (input.fromEnv) { value = env[input.fromEnv] ?? ''; source = 'env'; if (!value) throw new Error(`from_env: ${input.fromEnv} is empty or not set in this process`); }
  else { try { value = fs.readFileSync(input.fromFile!, 'utf8'); } catch (e) { throw new Error(`from_file: cannot read ${input.fromFile} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`); } source = 'file'; }
  value = value.replace(/^\s+|\s+$/g, '');
  if (!value) throw new Error('the secret value is empty');

  let created = false;
  let r = openVaultNonInteractive(env);
  if (!r.status.exists) {
    // the zero-friction default (initVaultDefault): reuse a key that exists, else a new random key in the keychain or the owner-only key file
    const given = resolveMasterSecret(env);
    let master: string;
    if (given && given.source !== 'passphrase') master = given.master;
    else {
      master = newMasterSecret();
      if (!(opts.keychain !== false && keychainSet(master))) { fs.mkdirSync(path.dirname(vaultKeyFilePath()), { recursive: true, mode: 0o700 }); fs.writeFileSync(vaultKeyFilePath(), master + '\n', { mode: 0o600 }); }
    }
    createVault(master); created = true;
    r = openVaultNonInteractive(env);
  }
  if (!r.vault) throw new Error(`the secrets vault is ${r.status.error ?? 'locked'} — the user unlocks it (cortex secrets unlock) or sets CORTEX_SECRETS_KEY`);
  const vault = r.vault;
  const replaced = vault.names().includes(name);
  if (replaced && !input.overwrite) throw new Error(`a secret named ${name} already exists — pass overwrite:true to replace it (the old value is kept in secrets.enc.bak), or choose another name`);
  const { expiryRemoved } = vault.set(name, value, { ...(input.provider ? { provider: input.provider } : {}), ...(input.note ? { note: input.note } : {}) });
  if (bind) vault.bind({ secret: name, envVar, scope: input.tool ? 'tool' : 'global', ...(input.tool ? { tool: input.tool } : {}) });
  let fileDeleted: boolean | undefined;
  if (source === 'file' && input.deleteFile) { try { fs.rmSync(input.fromFile!); fileDeleted = true; } catch { fileDeleted = false; } }
  // mask + bind from THIS turn on, also when no vault was open at startup (no session yet)
  if (env === process.env) recordVaultSession(vault, [...(session?.injected.keys() ?? [])], env);
  return { name, chars: value.length, created, replaced, ...(bind ? { boundAs: envVar, ...(input.tool ? { boundTool: input.tool } : {}) } : {}), source, ...(fileDeleted !== undefined ? { fileDeleted } : {}), ...(expiryRemoved !== undefined ? { expiryRemoved } : {}), vaultPath: vault.file };
}

/** Test hook: forget the recorded session. */
export function _resetVaultSessionForTests(): void { session = null; }
