/**
 * The optional, separately licensed packages a user can add to a nexus-cortex install (operator 2026-11-13: "I just want to run
 * `cortex update --browser --desktop` and be done with it … then a subsequent `cortex update` updates all packages installed").
 *
 *   @nexus-cortex/browser — the local browser (NEXUS_BROWSER_MODE=local)    AGPL-3.0-only OR Spitfire commercial
 *   @nexus-cortex/desktop — the desktop tool (NEXUS_DESKTOP=virtual|real)    AGPL-3.0-only OR Spitfire commercial
 *
 * Both install GLOBALLY beside nexus-cortex (the same `npm install -g` prefix), which is where core's resolvers look
 * (config/localBrowser.ts, config/localDesktop.ts). Detection uses `npm ls -g` so it sees exactly that prefix.
 */
import { spawnSync } from 'node:child_process';

export const OPTIONAL_PACKAGES = {
  browser: '@nexus-cortex/browser',
  desktop: '@nexus-cortex/desktop',
  // 2026-12-10: the library (`/ask`) and data (`/data`) packages are refreshed by `cortex update` like the other optional packages when installed
  librarian: '@nexus-cortex/librarian',
  ontology: '@nexus-cortex/ontology',
} as const;
export type OptionalKind = keyof typeof OPTIONAL_PACKAGES;
export const OPTIONAL_KINDS = Object.keys(OPTIONAL_PACKAGES) as OptionalKind[];

const isWin = process.platform === 'win32';

/** Which optional packages are installed globally (best-effort: an npm failure reads as "none"). */
export function installedOptionalPackages(): OptionalKind[] {
  const r = spawnSync('npm', ['ls', '-g', '--depth=0', '--json'], { encoding: 'utf8', shell: isWin });
  try {
    const deps = (JSON.parse(r.stdout || '{}') as { dependencies?: Record<string, unknown> }).dependencies ?? {};
    return OPTIONAL_KINDS.filter((k) => Object.prototype.hasOwnProperty.call(deps, OPTIONAL_PACKAGES[k]));
  } catch {
    return [];
  }
}

/** Installed global version of each optional package (best-effort; an npm failure reads as "none"). */
export function installedOptionalVersions(): Partial<Record<OptionalKind, string>> {
  const r = spawnSync('npm', ['ls', '-g', '--depth=0', '--json'], { encoding: 'utf8', shell: isWin });
  const out: Partial<Record<OptionalKind, string>> = {};
  try {
    const deps = (JSON.parse(r.stdout || '{}') as { dependencies?: Record<string, { version?: string }> }).dependencies ?? {};
    for (const k of OPTIONAL_KINDS) { const v = deps[OPTIONAL_PACKAGES[k]]?.version; if (v) out[k] = v; }
  } catch { /* none */ }
  return out;
}

/** The registry's `latest` for a package, or null (offline / not published). */
export function latestPublished(name: string): string | null {
  const r = spawnSync('npm', ['view', name, 'version'], { encoding: 'utf8', shell: isWin, timeout: 30000 });
  const v = (r.stdout || '').trim();
  return r.status === 0 && /^\d+\.\d+\.\d+/.test(v) ? v : null;
}

/** Compare two dotted versions numerically (pre-release/build suffixes ignored): >0 when a is newer than b. */
export function cmpVersions(a: string, b: string): number {
  const n = (v: string): number[] => v.replace(/^v/, '').split(/[-+]/)[0]!.split('.').map((x) => parseInt(x, 10) || 0);
  const x = n(a), y = n(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d !== 0) return d; }
  return 0;
}

/**
 * 2026-12-06 (field report: `cortex update` silently downgraded @nexus-cortex/desktop 0.11.7 -> 0.11.6). A package version shipped as a
 * privately released build outranks npm `latest` and may never be on npm at all; `npm install -g pkg@latest` then rolls it back with no warning.
 * An installed version that is NEWER than the registry's latest is therefore KEPT (and said so); older or equal is updated as before.
 * `latest` unknown (offline) -> update as before: the install fails visibly and leaves the previous version in place.
 */
export function splitOptionalUpdates(
  kinds: OptionalKind[], installed: Partial<Record<OptionalKind, string>>, latest: (name: string) => string | null,
): { update: OptionalKind[]; keep: { kind: OptionalKind; installed: string; latest: string }[] } {
  const update: OptionalKind[] = []; const keep: { kind: OptionalKind; installed: string; latest: string }[] = [];
  for (const k of kinds) {
    const have = installed[k]; const l = have ? latest(OPTIONAL_PACKAGES[k]) : null;
    if (have && l && cmpVersions(have, l) > 0) keep.push({ kind: k, installed: have, latest: l }); else update.push(k);
  }
  return { update, keep };
}

/** `npm install -g <specs…>` in one resolve, output shown to the user. */
export function npmInstallGlobal(specs: string[]): boolean {
  const r = spawnSync('npm', ['install', '-g', ...specs], { stdio: 'inherit', shell: isWin });
  return r.status === 0;
}

/** Run the (freshly installed) `cortex` bin for a follow-up step — a new process loads the new install, never this one's cache. */
export function runCortex(args: string[], extraEnv: Record<string, string> = {}): number {
  const r = spawnSync('cortex', args, { stdio: 'inherit', shell: isWin, env: { ...process.env, ...extraEnv } });
  return r.status ?? 1;
}

/** The follow-up that makes a just-installed package usable: the browser installs its runtime pieces; the desktop asks to be enabled. */
export function setupArgs(kind: OptionalKind, interactive: boolean): string[] | null {
  if (kind === 'browser') return ['browser', 'install', '--yes'];
  // Library / data packages need no setup step: an update only refreshes them; switching the surface on stays the user's choice (cortex librarian|ontology enable).
  if (kind === 'librarian' || kind === 'ontology') return null;
  // Desktop: macOS has only the real screen (typed confirmation, so a terminal is required); Linux defaults to the private virtual display.
  if (process.platform === 'darwin') return interactive ? ['desktop', 'enable', '--real'] : null;
  return ['desktop', 'enable', '--virtual', '--yes'];
}
