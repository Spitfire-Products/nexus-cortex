/**
 * Where the harness may scan a folder recursively (shared by every whole-tree scan: workspace delta for the judges, workspace snapshots,
 * the environment recon).
 *
 * A TUI started in the HOME folder used to run `find .` from it. On macOS that walks `~/Library/Group Containers` and `~/Library/Containers`
 * (other apps' data) and the system asks "iTerm.app would like to access data from other apps" (kernel: `find deny file-read-data ...`).
 * One pure decision here, used by every such scan:
 *
 *  - the scan root IS the home folder, or is above it (`/`, `/Users`, `/home`): NO whole-tree scan runs; the caller reports
 *    HOME_NOT_SCANNED instead. A lever (CORTEX_SCAN_HOME=1) allows it; the scan then prunes `Library` (macOS), `.Trash`, `node_modules`,
 *    `.git`, caches and other users' folders, and is capped in depth and time.
 *  - any other folder (a project, even one under home): scanned as before, no extra arguments.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export const HOME_NOT_SCANNED = 'working folder is the home folder: not scanned';

export interface ScanPlan {
  /** true: do not scan this folder (say HOME_NOT_SCANNED) */
  skip: boolean;
  reason?: string;
  /** directory names pruned wherever they occur (only set when a scan of home is explicitly allowed) */
  pruneNames: string[];
  /** paths pruned relative to the root, `./Library` form (only set when a scan of home is explicitly allowed) */
  prunePaths: string[];
  /** cap for `find -maxdepth` (0 = no cap) */
  maxDepth: number;
  /** cap for the whole scan, ms */
  timeoutMs: number;
}

const norm = (p: string): string => path.resolve(p).replace(/\/+$/, '') || '/';

/** True when `cwd` is the home folder or a folder above it (`/`, `/Users`, `/home`). */
export function isHomeOrAbove(cwd: string, home: string | undefined | null): boolean {
  if (!cwd) return false;
  const c = norm(cwd);
  if (c === '/') return true;
  if (!home) return false;
  const h = norm(home);
  return c === h || h.startsWith(c + '/');
}

/** Decide how (whether) `cwd` may be scanned. `allowHome` is the lever CORTEX_SCAN_HOME. Pure. */
export function planScan(cwd: string, home: string | undefined | null = process.env.HOME, platform: string = process.platform, allowHome: boolean = scanHomeAllowed(), readdir: (d: string) => string[] = (d) => fs.readdirSync(d)): ScanPlan {
  // macOS: `./Library` is never entered by a scan root-relative (it holds other apps' data and triggers the permission dialog when the root is, or
  // is reached from, the home folder); every other platform's ordinary folder gets no extra arguments
  const plain: ScanPlan = { skip: false, pruneNames: [], prunePaths: platform === 'darwin' ? ['./Library'] : [], maxDepth: 0, timeoutMs: 0 };
  if (!isHomeOrAbove(cwd, home)) return plain;
  if (!allowHome) return { ...plain, prunePaths: [], skip: true, reason: HOME_NOT_SCANNED };
  const names = ['.Trash', 'node_modules', '.git', '.cache', 'Caches', '.npm', '.gradle', '.m2', '.cargo', '.rustup', '.nvm', '.venv', '__pycache__'];
  const paths: string[] = [];
  if (platform === 'darwin') paths.push('./Library', './Applications', './Pictures', './Music', './Movies');
  // above home (`/Users`, `/home`, `/`): every entry that is not on the way to home is somebody else's (other users' folders, system folders)
  const c = norm(cwd); const h = home ? norm(home) : '';
  if (h && c !== h) {
    const keep = h.slice(c === '/' ? 1 : c.length + 1).split('/')[0];
    try { for (const e of readdir(c)) if (e !== keep) paths.push(`./${e}`); } catch { /* unreadable root: the depth cap still applies */ }
  }
  return { skip: false, pruneNames: names, prunePaths: paths, maxDepth: 4, timeoutMs: 8000 };
}

/** `process.env.CORTEX_SCAN_HOME` as a lever: 1 / true / on / yes. */
export function scanHomeAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|on|yes)$/i.test(String(env.CORTEX_SCAN_HOME ?? '').trim());
}

/**
 * The arguments to put right after `find .` (and before the tests) so the scan honours the plan: `-maxdepth N`, then
 * `( -path ./Library -o -name node_modules ... ) -prune -o`. Empty for a plain folder. The caller adds `-type f ...` after them.
 */
export function findPruneArgs(plan: ScanPlan): string[] {
  const out: string[] = [];
  if (plan.maxDepth > 0) out.push('-maxdepth', String(plan.maxDepth));
  const alts: string[][] = [...plan.prunePaths.map((p) => ['-path', p]), ...plan.pruneNames.map((n) => ['-name', n])];
  if (alts.length === 1) out.push(...alts[0]!, '-prune', '-o');
  else if (alts.length > 1) {
    out.push('(');
    alts.forEach((a, i) => { if (i) out.push('-o'); out.push(...a); });
    out.push(')', '-prune', '-o');
  }
  return out;
}

/** The same for a shell command line (`find . <this> -type f ...`): arguments quoted for /bin/sh. */
export function findPruneShell(plan: ScanPlan): string {
  const q = (a: string): string => (/^[A-Za-z0-9_./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);
  return findPruneArgs(plan).map((a) => (a === '(' || a === ')' ? `\\${a}` : q(a))).join(' ');
}
