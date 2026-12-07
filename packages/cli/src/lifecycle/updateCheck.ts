/**
 * Update check + self-update for the globally-installed CLI.
 *
 * This is the ONE canonical home for npm-package lifecycle. It can't live in core —
 * core is the orchestration library and must stay install/npm agnostic — so it lives
 * in the CLI package and every entry point calls the same functions (no per-bin flags).
 *
 * Behaviour is driven by the canonical CORTEX_UPDATE_POLICY setting:
 *   auto  → warn when interactive (TTY), error when programmatic (no TTY)   [default]
 *   off   → never check
 *   warn  → print a one-line notice, continue
 *   error → print + exit non-zero (75/EX_TEMPFAIL) so a programmatic caller must update
 *   force → auto-update, then exit so the caller re-invokes on the new version
 *
 * The registry is checked at most hourly (TTL cache in ~/.cortex/.update-check), so a
 * tight programmatic loop does not hammer npm. Every path is best-effort and must never
 * throw — a check failure can never break the CLI.
 */
import { spawnSync } from 'child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, cpSync, rmSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { getGlobalConfigDir, getGlobalEnvPath } from '@nexus-cortex/core';

const PKG_NAME = 'nexus-cortex'; // the meta package users install
const REGISTRY = `https://registry.npmjs.org/${PKG_NAME}/latest`;
const CHECK_TTL_MS = 60 * 60 * 1000; // re-check the registry at most hourly
const CACHE_PATH = join(getGlobalConfigDir(), '.update-check');

export type UpdatePolicy = 'off' | 'warn' | 'error' | 'force';

export function getCurrentVersion(): string | null {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
    return JSON.parse(readFileSync(pkgPath, 'utf8')).version || null;
  } catch {
    return null;
  }
}

export function semverGt(a: string, b: string): boolean {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return true;
    if ((pa[i] || 0) < (pb[i] || 0)) return false;
  }
  return false;
}

async function fetchLatestVersion(): Promise<string | null> {
  try {
    const https = await import('node:https');
    return await new Promise((resolve) => {
      const req = https.get(REGISTRY, { timeout: 3000 }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => { try { resolve(JSON.parse(body).version); } catch { resolve(null); } });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
    });
  } catch {
    return null;
  }
}

interface UpdateCache { lastCheck?: number; latest?: string | null; }

function readCache(): UpdateCache {
  try { return JSON.parse(readFileSync(CACHE_PATH, 'utf8')); } catch { return {}; }
}
function writeCache(c: UpdateCache): void {
  try { mkdirSync(dirname(CACHE_PATH), { recursive: true }); writeFileSync(CACHE_PATH, JSON.stringify(c)); } catch { /* ignore */ }
}

/** Lightweight policy read (avoids constructing SettingsLoader + its startup logging). */
function readPolicyRaw(): string {
  if (process.env.CORTEX_UPDATE_POLICY) return process.env.CORTEX_UPDATE_POLICY;
  try {
    const p = getGlobalEnvPath();
    if (existsSync(p)) {
      const m = readFileSync(p, 'utf8').match(/^CORTEX_UPDATE_POLICY=(.*)$/m);
      if (m) return m[1].trim().replace(/^["']|["']$/g, '');
    }
  } catch { /* fall through to default */ }
  return 'auto';
}

/** Subcommands that are infrastructure, not a model conversation (canon sync, schedule, secrets, config …). A stale version must NEVER block them:
 *  2026-12-06 the 4.141.5 release made every launchd job that shells out to `cortex` (canon-sync, schedule list) exit 75 for ~4 h on m2.
 *  Model-driving ones (a prompt, agent, run, autoresearch, message, tmux) keep the hard stop. Same list as bin/cortex.js COMMANDER_SUBCOMMANDS minus those. */
export const INFRA_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'models', 'mcp', 'config', 'permissions', 'context', 'tools', 'middleware', 'artifact', 'cache', 'system-messages',
  'update', 'uninstall', 'setup', 'secrets', 'canon', 'features', 'sessions', 'server', 'browser', 'desktop', 'schedule',
  'browser-secrets', 'hooks', 'ask',
]);
/** error → warn for an infrastructure invocation (first non-flag argument is the subcommand; unknown flag shapes stay strict). */
export function policyForInvocation(policy: UpdatePolicy, argv: readonly string[] = process.argv): UpdatePolicy {
  if (policy !== 'error') return policy;
  const rest = argv.slice(2); let i = 0;
  while (i < rest.length && (rest[i] === '--quiet' || rest[i] === '-q' || rest[i] === '--json')) i++;   // value-less flags only
  const first = rest[i];
  return first && INFRA_SUBCOMMANDS.has(first) ? 'warn' : policy;
}

/** Resolve the effective policy: 'auto' → warn when interactive, error when programmatic. */
export function resolvePolicy(): UpdatePolicy {
  const raw = readPolicyRaw();
  if (raw === 'auto') return process.stdout.isTTY ? 'warn' : 'error';
  if (raw === 'off' || raw === 'warn' || raw === 'error' || raw === 'force') return raw;
  return 'warn';
}

/** Run the self-update (visible npm output). Returns true on success. */
/** Update nexus-cortex AND every optional package that is installed (plus any `extra` ones requested), in ONE npm resolve. */
export function runUpdate(extra: string[] = []): boolean {
  const specs = [`${PKG_NAME}@latest`, ...[...new Set(extra)].map((p) => `${p}@latest`)];
  // 2026-11-13: right after a release npm can list a version whose tarball its CDN does not serve yet (E404 on the .tgz; seen twice,
  // cleared within ~4 min). Retry twice, 90 s apart, before giving up — a failed install leaves the previous version in place.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = spawnSync('npm', ['install', '-g', ...specs], { stdio: 'inherit', shell: process.platform === 'win32' });
    if (res.status === 0) {
      writeCache({ lastCheck: Date.now(), latest: null });
      return true;
    }
    if (attempt < 3) {
      process.stderr.write(`\nnpm install failed (attempt ${attempt}/3). If a version was published minutes ago npm may still be making it available — retrying in 90 s…\n`);
      spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},90000)'], { stdio: 'ignore' });
    }
  }
  return false;
}

function personalDirReadme(kind: string): string {
  return `# Your personal ${kind}\n\n` +
    `Drop your own ${kind} here — they load alongside the ones that ship with nexus-cortex,\n` +
    `and override a builtin of the same name. Browse the builtins for working examples in:\n` +
    `  ~/.cortex/builtin/${kind}/\n` +
    `(that folder is a read-only reference, re-synced to the installed version on each run.)\n`;
}

/**
 * Keep the user's ~/.cortex in sync with the install on every run:
 *  - seed the LOADED personal extension dirs (~/.cortex/{agents,skills,commands,system-messages})
 *    so there's an obvious, accessible place to add your own;
 *  - refresh a browsable, read-only reference copy of the shipped builtins at ~/.cortex/builtin/,
 *    version-gated so a package update (new/changed prompt, skill, agent) propagates here too.
 *
 * The builtins the system actually LOADS are read from the install dir ($CORTEX_ROOT/.cortex),
 * so they're never stale on their own — this only mirrors them somewhere reachable. The reference
 * is intentionally NOT a loaded tier, so it can't create duplicate skills/agents. Best-effort.
 */
function syncBuiltinScaffold(): void {
  try {
    // Global installs only (skip source/dev runs) — same gate as the update check.
    if (!dirname(fileURLToPath(import.meta.url)).includes('node_modules')) return;
    const cortexRoot = process.env.CORTEX_ROOT;
    if (!cortexRoot) return;
    const src = join(cortexRoot, '.cortex');
    if (!existsSync(src)) return;
    const personal = getGlobalConfigDir();

    // 1. Seed the loaded personal extension dirs (where users add their own).
    for (const kind of ['agents', 'skills', 'commands', 'system-messages']) {
      const dir = join(personal, kind);
      if (!existsSync(dir)) {
        try { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'README.md'), personalDirReadme(kind)); } catch { /* ignore */ }
      }
    }

    // 2. Version-gated refresh of the browsable builtin reference (NOT a loaded tier).
    const ref = join(personal, 'builtin');
    const verFile = join(ref, '.synced-version');
    const current = getCurrentVersion() || '';
    let synced = '';
    try { synced = readFileSync(verFile, 'utf8').trim(); } catch { /* not synced yet */ }
    if (synced !== current) {
      try { rmSync(ref, { recursive: true, force: true }); } catch { /* ignore */ }
      cpSync(src, ref, { recursive: true });
      try { writeFileSync(verFile, current); } catch { /* ignore */ }
    }
  } catch { /* never let scaffold sync break the CLI */ }
}

/**
 * Startup update check. Best-effort, gated by policy. Only runs for real global installs
 * (skips source/dev runs). Never throws.
 */
export async function checkForUpdate(): Promise<void> {
  try {
    // Mirror the shipped builtins into the user's reachable ~/.cortex (and seed the personal
    // extension dirs), version-gated so package updates propagate. Independent of update policy.
    syncBuiltinScaffold();

    const policy = policyForInvocation(resolvePolicy());
    if (policy === 'off') return;

    const current = getCurrentVersion();
    if (!current) return;
    // Only meaningful for an actual global install, not source/dev runs.
    if (!dirname(fileURLToPath(import.meta.url)).includes('node_modules')) return;

    let cache = readCache();
    const stale = !cache.lastCheck || Date.now() - cache.lastCheck > CHECK_TTL_MS;
    if (stale) {
      const latest = await fetchLatestVersion();
      cache = { lastCheck: Date.now(), latest: latest ?? cache.latest ?? null };
      writeCache(cache);
    }

    const latest = cache.latest;
    if (!latest || !semverGt(latest, current)) return; // up to date / unknown → proceed

    const msg = `nexus-cortex ${current} is out of date (latest ${latest}).`;

    if (policy === 'warn') {
      process.stderr.write(`\n  [update] available: ${current} -> ${latest} · run \`cortex update\`\n\n`);
      return;
    }

    if (policy === 'force') {
      process.stderr.write(`\n${msg} Auto-updating…\n\n`);
      if (runUpdate()) {
        process.stderr.write('\n[OK] Updated. Re-run your command on the new version.\n');
        process.exit(0);
      }
      process.stderr.write('\n[WARN] Auto-update failed; continuing on the current version.\n');
      return;
    }

    // policy === 'error' (default for non-interactive / programmatic use)
    process.stderr.write(
      `\n[update-required] ${msg}\n  Run: cortex update` +
      `   (or set CORTEX_UPDATE_POLICY=warn to allow running a stale version)\n\n`,
    );
    process.exit(75); // EX_TEMPFAIL — a distinct, retryable signal for orchestrators
  } catch {
    /* never let the update check break the CLI */
  }
}
