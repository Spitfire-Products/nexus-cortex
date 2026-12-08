/**
 * External tools for the narrow bash+edit frame: sgrep (hybrid semantic+lexical code search) and ripgrep, installed into
 * `<CORTEX_HOME|~>/.cortex/bin` — the directory the Bash tool prepends to its PATH (executors/utils/killGuard.ts harnessBinDir) and
 * the orient scaffold advertises ("-- search: prefer rg … | sgrep …"). Nothing ships INSIDE the npm package: each tool is a pinned
 * release asset downloaded at first run (or `cortex tools install`), verified against a pinned sha256, extracted with the host's
 * `tar`. Sources: sgrep from the in-house release store github.com/Spitfire-Products/cortex-tools (public; Linux x64 AND macOS
 * arm64/x64 builds of our fork Spitfire-Products/sgrep, branch `spitfire-build` @ b3416b54d21e = upstream main + incremental
 * re-indexing (upstream PR context-dot-dev/sgrep#28); the Linux musl build uses mimalloc as its allocator — upstream's own macOS
 * tarball is cut from the v0.3.0 tag and lacks the flags the orient line relies on), ripgrep from BurntSushi/ripgrep releases. An asset is identified by its sha256 AND the manifest version string (the
 * binary's own `--version` is never compared — the inc1 build still prints 0.3.0): a changed pin re-installs either way.
 *
 * Policy (canonical setting CORTEX_TOOLS_AUTO_INSTALL): auto (default — install missing/outdated tools on startup, TTL-gated, best-effort,
 * never blocks the CLI on a network failure) | off (never download; `cortex tools install` still works explicitly). Bench containers run
 * `off` (the box package cache provides the same binaries). Every path here is best-effort and must never throw into the CLI.
 */
import { createHash } from 'crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { createWriteStream } from 'fs';
import { spawnSync } from 'child_process';
import { join } from 'path';
import { tmpdir } from 'os';
import { getGlobalConfigDir, getGlobalEnvPath } from '@nexus-cortex/core';

export type AssetKind = 'bin' | 'tar';
export interface ToolAsset { url: string; sha256: string; kind: AssetKind; member?: string }
export interface ToolSpec { version: string; assets: Record<string, ToolAsset> }
export type ToolManifest = Record<string, ToolSpec>;
export type ToolsPolicy = 'auto' | 'off';
export interface InstallResult { tool: string; status: 'installed' | 'up-to-date' | 'unsupported' | 'failed'; version?: string; error?: string }
export interface StatusRow { tool: string; pinned: string; installed: string | null; path: string; supported: boolean }

const CT = 'https://github.com/Spitfire-Products/cortex-tools/releases/download/sgrep-0.3.0-inc1';
const RG = 'https://github.com/BurntSushi/ripgrep/releases/download/15.2.0';
const rg = (triple: string, ext = 'tar.gz') => `${RG}/ripgrep-15.2.0-${triple}.${ext}`;

/** Pinned versions + per-platform assets. Bump here (and the LEDGER line in .env) to roll a tool forward. */
export const TOOLS_MANIFEST: ToolManifest = {
  sgrep: {
    // Manifest version is '0.3.0-inc1' although the binary still prints `sgrep 0.3.0`: nothing compares the two (installOne compares
    // state.version AND state.sha256 with the pin), and the distinct string makes `cortex tools status` show the old install as outdated.
    version: '0.3.0-inc1',
    assets: {
      // static musl build (mimalloc allocator) runs on every x86_64 Linux (glibc and Alpine alike)
      'linux-x64': { url: `${CT}/sgrep-0.3.0-inc1-x86_64-linux-musl`, sha256: '0fda49c470b31663f8c8acefe65c615580044be7ac076e8c556a50259efd4058', kind: 'bin' },
      // built by cortex-tools' macOS job from the same fork commit: upstream's own macOS tarball is the v0.3.0 TAG, which predates
      // --explain/--stdin/--rg-json, and the pre-inc1 builds lack incremental re-indexing (all report 0.3.0 — the pin tells them apart)
      'darwin-arm64': { url: `${CT}/sgrep-0.3.0-inc1-aarch64-darwin`, sha256: 'cbf43c806cdac6f6873b8a9559ff4c1f51d30162e7f93f57c45fa1173db66744', kind: 'bin' },
      // Intel macOS (minimum macOS 11.0), cross-compiled by cortex-tools' macOS job from the same pin (targets=macos-x64, 2026-11-05)
      'darwin-x64': { url: `${CT}/sgrep-0.3.0-inc1-x86_64-darwin`, sha256: 'e9e6a89371fc349635fadddf67068b3fbe6342b0e9fc79ccf54863f315c54398', kind: 'bin' },
    },
  },
  rg: {
    version: '15.2.0',
    assets: {
      'linux-x64': { url: rg('x86_64-unknown-linux-musl'), sha256: '33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c', kind: 'tar', member: 'ripgrep-15.2.0-x86_64-unknown-linux-musl/rg' },
      'linux-arm64': { url: rg('aarch64-unknown-linux-musl'), sha256: '800b1e7206afe799dfb5a6901f23147cfaabe0e52210538100f61e86e1740915', kind: 'tar', member: 'ripgrep-15.2.0-aarch64-unknown-linux-musl/rg' },
      'darwin-arm64': { url: rg('aarch64-apple-darwin'), sha256: '3750b2e93f37e0c692657da574d7019a101c0084da05a790c83fd335bad973e4', kind: 'tar', member: 'ripgrep-15.2.0-aarch64-apple-darwin/rg' },
      'darwin-x64': { url: rg('x86_64-apple-darwin'), sha256: 'af7825fcc69a2afc7a7aea55fc9af90e26421d8f20fe59df32e233c0b8a231c1', kind: 'tar', member: 'ripgrep-15.2.0-x86_64-apple-darwin/rg' },
      'win32-x64': { url: rg('x86_64-pc-windows-msvc', 'zip'), sha256: '71b2fef860abe467217a538ff31de02f5258807c0129f771846f87bd029aafc5', kind: 'tar', member: 'ripgrep-15.2.0-x86_64-pc-windows-msvc/rg.exe' },
      'win32-arm64': { url: rg('aarch64-pc-windows-msvc', 'zip'), sha256: 'e4abca10c3a64ebea742667dd7009449d49403db5460dd6873e389fa2945360f', kind: 'tar', member: 'ripgrep-15.2.0-aarch64-pc-windows-msvc/rg.exe' },
    },
  },
};

const CHECK_TTL_MS = 24 * 60 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 30_000;

export const platformKey = (): string => `${process.platform}-${process.arch}`;
export const toolsBinDir = (): string => join(getGlobalConfigDir(), 'bin');
const statePath = () => join(toolsBinDir(), '.tools.json');
const checkPath = () => join(getGlobalConfigDir(), '.tools-check');
/** Stamp of the last FAILED re-pin attempt: a changed pin retries after this short backoff, not on every startup (offline = 30 s timeout each run). */
const retryPath = () => join(getGlobalConfigDir(), '.tools-repin-retry');
const REPIN_RETRY_MS = 15 * 60_000;
const exeName = (tool: string) => (process.platform === 'win32' ? `${tool}.exe` : tool);

type State = Record<string, { version: string; sha256?: string; installedAt: string; platform: string }>;
function readState(): State { try { return JSON.parse(readFileSync(statePath(), 'utf8')); } catch { return {}; } }
function writeState(s: State): void { try { mkdirSync(toolsBinDir(), { recursive: true }); writeFileSync(statePath(), JSON.stringify(s, null, 2)); } catch { /* best-effort */ } }

/** Lightweight policy read (env, then ~/.cortex/.env) — mirrors updateCheck's readPolicyRaw; no SettingsLoader startup cost. */
export function resolveToolsPolicy(): ToolsPolicy {
  let raw = process.env.CORTEX_TOOLS_AUTO_INSTALL ?? '';
  if (!raw) {
    try {
      const p = getGlobalEnvPath();
      if (existsSync(p)) { const m = readFileSync(p, 'utf8').match(/^CORTEX_TOOLS_AUTO_INSTALL=(.*)$/m); if (m) raw = m[1].trim().replace(/^["']|["']$/g, ''); }
    } catch { /* default */ }
  }
  raw = raw.trim().toLowerCase();
  return raw === 'off' || raw === 'false' || raw === '0' ? 'off' : 'auto';
}

async function download(url: string, dest: string, redirects = 0): Promise<void> {
  if (redirects > 6) throw new Error('too many redirects');
  const mod = url.startsWith('https:') ? await import('node:https') : await import('node:http');
  await new Promise<void>((resolve, reject) => {
    const req = mod.get(url, { timeout: DOWNLOAD_TIMEOUT_MS, headers: { 'user-agent': 'nexus-cortex-tools' } }, (res) => {
      const code = res.statusCode ?? 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        download(next, dest, redirects + 1).then(resolve, reject); return;
      }
      if (code !== 200) { res.resume(); reject(new Error(`HTTP ${code} for ${url}`)); return; }
      const out = createWriteStream(dest);
      res.pipe(out); out.on('finish', () => out.close(() => resolve())); out.on('error', reject); res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('download timed out')); });
  });
}

const sha256File = (p: string): string => createHash('sha256').update(readFileSync(p)).digest('hex');

/** Extract `member` from a tar/tar.gz/zip archive with the host's tar (bsdtar on macOS/Windows reads zip). */
function extractMember(archive: string, member: string, outDir: string): string {
  const r = spawnSync('tar', ['-xf', archive, '-C', outDir, member], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`tar extract failed: ${(r.stderr || '').trim().slice(0, 200)}`);
  const p = join(outDir, member);
  if (!existsSync(p)) throw new Error(`archive has no member ${member}`);
  return p;
}

async function installOne(tool: string, spec: ToolSpec, opts: { force?: boolean; log: (s: string) => void }): Promise<InstallResult> {
  const asset = spec.assets[platformKey()];
  if (!asset) return { tool, status: 'unsupported', version: spec.version };
  const bin = toolsBinDir(); const target = join(bin, exeName(tool));
  const state = readState();
  if (!opts.force && state[tool]?.version === spec.version && state[tool]?.sha256 === asset.sha256 && existsSync(target)) return { tool, status: 'up-to-date', version: spec.version };
  const work = mkdtempSync(join(tmpdir(), `cortex-tool-${tool}-`));
  try {
    const archive = join(work, 'asset');
    await download(asset.url, archive);
    const got = sha256File(archive);
    if (got !== asset.sha256) throw new Error(`sha256 mismatch for ${tool} (${got.slice(0, 12)}… ≠ pinned ${asset.sha256.slice(0, 12)}…)`);
    const file = asset.kind === 'bin' ? archive : extractMember(archive, asset.member || tool, work);
    mkdirSync(bin, { recursive: true });
    const tmpTarget = `${target}.tmp-${process.pid}`;
    copyFileSync(file, tmpTarget); chmodSync(tmpTarget, 0o755); renameSync(tmpTarget, target);
    state[tool] = { version: spec.version, sha256: asset.sha256, installedAt: new Date().toISOString(), platform: platformKey() };
    writeState(state);
    opts.log(`[tools] ${tool} ${spec.version} → ${target}`);
    return { tool, status: 'installed', version: spec.version };
  } catch (e) {
    return { tool, status: 'failed', version: spec.version, error: e instanceof Error ? e.message : String(e) };
  } finally {
    try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/** Install the named tools (default: every tool in the manifest). Explicit path — runs regardless of policy. */
export async function installTools(names: string[] = [], opts: { manifest?: ToolManifest; force?: boolean; log?: (s: string) => void } = {}): Promise<InstallResult[]> {
  const manifest = opts.manifest ?? TOOLS_MANIFEST; const log = opts.log ?? ((s: string) => process.stderr.write(`${s}\n`));
  const list = names.length ? names : Object.keys(manifest);
  const out: InstallResult[] = [];
  for (const tool of list) {
    const spec = manifest[tool];
    if (!spec) { out.push({ tool, status: 'failed', error: `unknown tool (known: ${Object.keys(manifest).join(', ')})` }); continue; }
    out.push(await installOne(tool, spec, { force: opts.force, log }));
  }
  return out;
}

export function toolsStatus(opts: { manifest?: ToolManifest } = {}): StatusRow[] {
  const manifest = opts.manifest ?? TOOLS_MANIFEST; const state = readState(); const bin = toolsBinDir();
  return Object.entries(manifest).map(([tool, spec]) => {
    const p = join(bin, exeName(tool));
    const present = (() => { try { return statSync(p).isFile(); } catch { return false; } })();
    return { tool, pinned: spec.version, installed: present ? (state[tool]?.version ?? 'unknown') : null, path: p, supported: Boolean(spec.assets[platformKey()]) };
  });
}

/** True when a managed install is recorded for a tool whose pin (version + sha256) differs from the manifest — or the record predates sha256
 *  stamping (legacy). Tools with no record (never installed, or the user's own binary elsewhere) are NOT stale: they stay on the TTL. */
function hasStalePin(manifest: ToolManifest): boolean {
  const state = readState();
  return Object.entries(manifest).some(([tool, spec]) => {
    const asset = spec.assets[platformKey()]; const rec = state[tool];
    return Boolean(asset && rec && (rec.version !== spec.version || rec.sha256 !== asset.sha256));
  });
}

/** Startup hook: under policy `auto`, install missing/outdated tools at most once per TTL. Best-effort, never throws, never blocks on failure. */
export async function ensureTools(opts: { manifest?: ToolManifest; log?: (s: string) => void; ttlMs?: number } = {}): Promise<void> {
  try {
    if (resolveToolsPolicy() === 'off') return;
    const ttl = opts.ttlMs ?? CHECK_TTL_MS; const cp = checkPath();
    let last = 0; try { last = Number(readFileSync(cp, 'utf8')) || 0; } catch { /* never checked */ }
    const manifest = opts.manifest ?? TOOLS_MANIFEST;
    // A changed pin is acted on immediately; the TTL only throttles re-verification of installs that already match the pin.
    const stale = hasStalePin(manifest);
    if (!stale && ttl > 0 && Date.now() - last < ttl) return;
    if (stale && ttl > 0) { let lr = 0; try { lr = Number(readFileSync(retryPath(), 'utf8')) || 0; } catch { /* no failed attempt */ } if (Date.now() - lr < REPIN_RETRY_MS) return; }
    const log = opts.log ?? ((s: string) => { if (process.stderr.isTTY) process.stderr.write(`${s}\n`); });
    const results = await installTools(Object.keys(manifest), { manifest, log });
    for (const r of results) if (r.status === 'failed') log(`[tools] ${r.tool}: not installed (${r.error}); run \`cortex tools install ${r.tool}\` later or set CORTEX_TOOLS_AUTO_INSTALL=off`);
    // a failed re-pin keeps the old binary and leaves the stamp alone, so a run after the 15 min backoff retries instead of waiting out the 24 h TTL
    if (stale && results.some((r) => r.status === 'failed')) { try { mkdirSync(getGlobalConfigDir(), { recursive: true }); writeFileSync(retryPath(), String(Date.now())); } catch { /* best-effort */ } return; }
    try { mkdirSync(getGlobalConfigDir(), { recursive: true }); writeFileSync(cp, String(Date.now())); } catch { /* best-effort */ }
  } catch { /* never let the tools check break the CLI */ }
}
