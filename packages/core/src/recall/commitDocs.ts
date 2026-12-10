/**
 * Git COMMIT MESSAGES as a recall corpus (2026-12-10; spec docs/RECALL_STANDING_RULES_SPEC.md §6).
 *
 * The commit messages of the git repository that contains the project directory are a dense record of what was changed and why. This module builds
 * them into small markdown docs (one per ISO week, sharded into 00..03 by a hash of the week so a new commit dirties ONE shard) that the per-prompt
 * recall engine and the mid-loop reference search rank with sgrep like the memory / skills / history corpora.
 *
 * DARK: `CORTEX_RECALL_COMMITS === 'true'` AND `CORTEX_RECALL === 'true'`. Off ⇒ nothing here spawns git, reads or writes a file. No model call.
 * A query only READS what already exists; the docs are built in the background (promptRecall.kickCommitsBuild: detached, single-flight through the
 * warm lock, hard time cap, every failure swallowed). git is spawned with an argument ARRAY (never a shell string), read-only subcommands only
 * (`rev-parse`, `log`), GIT_OPTIONAL_LOCKS=0, --no-pager and a timeout. Commit text is scrubbed of secrets before it is written; events carry numbers only.
 *
 * Layout: `<home>/.cache/nexus-canon/commit-docs/<sha1(toplevel)[:10]>/{00..03}/<yyyy>-W<ww>.md` + `state.json` (last indexed commit, per-week counts).
 */
import { createHash } from 'crypto';
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { scrubSecrets } from 'nexus-canon';

export const COMMITS_SHARDS = 4;
export const COMMITS_BODY_MAX = 1200;
export const COMMITS_FILES_MAX = 12;
export const COMMITS_SUBJECT_MAX = 300;
/** Hard wall-clock cap of one background build (the build is detached; the cap only bounds how long it may hold the warm lock). */
export const COMMITS_BUILD_CAP_MS = 60_000;
/** Per-git-call timeout. */
export const COMMITS_GIT_TIMEOUT_MS = 30_000;
/** The abbreviation shown in headings and cites. */
export const COMMIT_HASH_LEN = 10;

const flagTrue = (v: string | undefined): boolean => v === 'true';
/** `CORTEX_RECALL_COMMITS === 'true'` AND `CORTEX_RECALL === 'true'`. Anything else (unset, 'false', '1') is off. */
export const commitsEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => flagTrue(env.CORTEX_RECALL) && flagTrue(env.CORTEX_RECALL_COMMITS);
const posInt = (v: string | undefined, d: number): number => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= 1 ? n : d; };
/** `CORTEX_RECALL_COMMITS_DAYS` (default 120): only commits newer than this many days are indexed on a first build. */
export const commitsDays = (env: NodeJS.ProcessEnv = process.env): number => posInt(env.CORTEX_RECALL_COMMITS_DAYS, 120);
/** `CORTEX_RECALL_COMMITS_MAX` (default 3000): at most this many commits per `git log`. */
export const commitsMax = (env: NodeJS.ProcessEnv = process.env): number => posInt(env.CORTEX_RECALL_COMMITS_MAX, 3000);

const recallHome = (env: NodeJS.ProcessEnv): string => env.CORTEX_HOME || env.HOME || os.homedir();
/** `<home>/.cache/nexus-canon/commit-docs/<sha1(toplevel)[:10]>` — next to the history docs (`<home>/.cache/nexus-canon/history`). */
export function commitDocsRoot(env: NodeJS.ProcessEnv, toplevel: string): string {
  let real = toplevel; try { real = fs.realpathSync(toplevel); } catch { /* use as given */ }
  return path.join(recallHome(env), '.cache', 'nexus-canon', 'commit-docs', createHash('sha1').update(real).digest('hex').slice(0, 10));
}

const toplevelCache = new Map<string, string | null>();
export const _resetCommitsCacheForTests = (): void => { toplevelCache.clear(); };
/**
 * The repository root that contains `projectDir`: the nearest ancestor holding a `.git` entry (directory, or the file of a worktree/submodule). Pure fs
 * (NO git process), cached per process; null when there is none. The background build confirms it with `git rev-parse --show-toplevel`.
 */
export function findGitToplevel(projectDir: string | undefined): string | null {
  if (!projectDir) return null;
  if (toplevelCache.has(projectDir)) return toplevelCache.get(projectDir)!;
  let found: string | null = null;
  try {
    let d = fs.realpathSync(projectDir);
    for (let i = 0; i < 64; i++) {
      if (fs.existsSync(path.join(d, '.git'))) { found = d; break; }
      const up = path.dirname(d); if (up === d) break; d = up;
    }
  } catch { /* unreadable */ }
  toplevelCache.set(projectDir, found);
  return found;
}

/** The docs directory for the repo containing `projectDir`, or null (lever off — before any fs access — or not a repo). */
export function commitDocsDirFor(env: NodeJS.ProcessEnv, projectDir: string | undefined): string | null {
  if (!commitsEnabled(env)) return null;
  const top = findGitToplevel(projectDir); return top ? commitDocsRoot(env, top) : null;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Scrub
// ---------------------------------------------------------------------------------------------------------------------------------------------

const EXTRA_SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, '$1[redacted]@'],            // https://user:token@host
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]'],                     // bearer / basic auth values
  [/\bsk-[A-Za-z0-9_-]{16,}/g, '[redacted]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[redacted]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[redacted]'],
  [/\bxox[a-z]-[A-Za-z0-9-]{10,}/g, '[redacted]'],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[redacted]'],
  [/\b[0-9a-fA-F]{32,}\b/g, '[redacted]'],                                              // long hex runs (keys, digests)
  [/(?=[A-Za-z0-9+]*\d)(?=[A-Za-z0-9+]*[A-Za-z])[A-Za-z0-9+]{32,}={0,2}/g, '[redacted]'], // long base64-looking runs (letters AND digits)
];
/** The canon package's secret scrub (typed tags normalised to `[redacted]`) plus a minimal mirror of the obvious token shapes. */
export function scrubCommitText(s: string): string {
  let out = String(s ?? '');
  try { out = scrubSecrets(out); } catch { /* the mirror below still runs */ }
  out = out.replace(/\[redacted:[a-z0-9-]+\]/gi, '[redacted]');
  for (const [re, sub] of EXTRA_SECRET_PATTERNS) out = out.replace(re, sub);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------------------------------------------------------------------------

export type RunGit = (args: string[]) => Promise<string>;
const READ_ONLY_GIT = new Set(['rev-parse', 'log']);
/** The real git runner for `cwd`: execFile with an argument array, read-only subcommands only, no pager, no optional locks, a timeout. */
export function makeRunGit(cwd: string, env: NodeJS.ProcessEnv = process.env, timeoutMs: number = COMMITS_GIT_TIMEOUT_MS): RunGit {
  return (args: string[]) => new Promise<string>((resolve, reject) => {
    if (!READ_ONLY_GIT.has(args[0] ?? '')) return reject(new Error('git subcommand not allowed'));
    try {
      execFile('git', ['--no-pager', '-C', cwd, '-c', 'core.quotePath=false', '-c', 'log.showSignature=false', ...args],
        { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', LC_ALL: 'C' }, windowsHide: true },
        (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
    } catch (e) { reject(e); }
  });
}

const RS = '\x1e'; const US = '\x1f';
const LOG_FORMAT = `--format=%x1e%H%x1f%ad%x1f%s%x1f%b%x1f`;

export interface CommitRec { hash: string; date: string; subject: string; body: string; files: string[] }
/** Parse the `git log --format=<RS>%H<US>%ad<US>%s<US>%b<US> --name-only` output (garbage records are dropped). */
export function parseGitLog(out: string): CommitRec[] {
  const recs: CommitRec[] = [];
  for (const raw of String(out ?? '').split(RS)) {
    if (!raw.trim()) continue;
    const f = raw.split(US); if (f.length < 5) continue;
    const hash = f[0]!.trim().toLowerCase(); const date = f[1]!.trim();
    if (!/^[0-9a-f]{40,64}$/.test(hash) || !/^\d{4}-\d\d-\d\d$/.test(date)) continue;
    const files = f.slice(4).join(US).split('\n').map((x) => x.trim()).filter(Boolean);
    recs.push({ hash, date, subject: f[2]!, body: f[3]!, files });
  }
  return recs;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Docs
// ---------------------------------------------------------------------------------------------------------------------------------------------

/** ISO-8601 week key `<yyyy>-W<ww>` of a `yyyy-mm-dd` date (UTC arithmetic, so the key does not depend on the time zone). */
export function isoWeekKey(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d)); const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);                                   // the Thursday of this week decides the ISO year
  const yearStart = Date.UTC(t.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((t.getTime() - yearStart) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}
/** Shard `00`..`03` of a week: a hash of the date bucket, so one new commit dirties one shard. */
export function weekShard(weekKey: string, shards: number = COMMITS_SHARDS): string {
  return String(parseInt(createHash('sha1').update(weekKey).digest('hex').slice(0, 8), 16) % shards).padStart(2, '0');
}

const cap = (t: string, max: number): string => (t.length <= max ? t : `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`);

export interface CommitBlock { hash: string; date: string; text: string }
/** One commit as a markdown block. Body lines are INDENTED two spaces so a body line can never read as a `## ` heading (or frontmatter) to the chunker or to the block parser. */
export function formatCommitBlock(c: CommitRec): CommitBlock {
  const subject = cap(scrubCommitText(c.subject.slice(0, 1000)).replace(/\s+/g, ' ').trim(), COMMITS_SUBJECT_MAX) || '(no subject)';
  const body = cap(scrubCommitText(c.body.slice(0, 4000)).replace(/\r/g, '').trim(), COMMITS_BODY_MAX);
  const lines = [`## ${c.hash.slice(0, COMMIT_HASH_LEN)} ${c.date} ${subject}`];
  let blank = false;
  for (const l of body.split('\n')) { if (!l.trim()) { blank = true; continue; } if (blank && lines.length > 1) lines.push(''); blank = false; lines.push(`  ${l.trimEnd()}`); }
  if (c.files.length) {
    const shown = c.files.slice(0, COMMITS_FILES_MAX).map((f) => scrubCommitText(f));
    const more = c.files.length - shown.length;
    lines.push(`files: ${shown.join(', ')}${more > 0 ? `, +${more} more` : ''}`);
  }
  return { hash: c.hash.slice(0, COMMIT_HASH_LEN), date: c.date, text: lines.join('\n') };
}

/** `## <hash> <yyyy-mm-dd> <subject>` */
export const COMMIT_HEADING = /^## ([0-9a-f]{7,64}) (\d{4}-\d\d-\d\d)(?: |$)/;
/** Parse a week doc back into its blocks (the inverse of renderWeekDoc). */
export function parseWeekDoc(md: string): CommitBlock[] {
  const out: CommitBlock[] = []; let cur: { hash: string; date: string; lines: string[] } | null = null;
  const flush = (): void => { if (cur) { while (cur.lines.length && !cur.lines[cur.lines.length - 1]!.trim()) cur.lines.pop(); out.push({ hash: cur.hash, date: cur.date, text: cur.lines.join('\n') }); } };
  for (const l of String(md ?? '').split('\n')) {
    const m = COMMIT_HEADING.exec(l);
    if (m) { flush(); cur = { hash: m[1]!, date: m[2]!, lines: [l] }; } else if (cur) cur.lines.push(l);
  }
  flush();
  return out;
}
/** A week doc: frontmatter (`name`, `description`), then the commits newest first. */
export function renderWeekDoc(weekKey: string, blocks: CommitBlock[]): string {
  const dates = blocks.map((b) => b.date).sort();
  const range = dates.length ? `${dates[0]}..${dates[dates.length - 1]}` : weekKey;
  return `---\nname: commits-${weekKey}\ndescription: git commits ${range} (${blocks.length} commits)\n---\n# commits ${weekKey}\n\n${blocks.map((b) => b.text).join('\n\n')}\n`;
}

/** Newest first: by date (descending); a stable sort keeps git's own order (newest first) within a day, and new blocks are listed before old ones. */
function mergeBlocks(fresh: CommitBlock[], old: CommitBlock[]): CommitBlock[] {
  const seen = new Set<string>(); const all: CommitBlock[] = [];
  for (const b of [...fresh, ...old]) { if (seen.has(b.hash)) continue; seen.add(b.hash); all.push(b); }
  return all.map((b, i) => ({ b, i })).sort((x, y) => (x.b.date === y.b.date ? x.i - y.i : x.b.date < y.b.date ? 1 : -1)).map((x) => x.b);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------------------------------------------------------------------------

export interface CommitsState { v: 1; toplevel: string; last: string; days: number; max: number; weekCounts: Record<string, number>; builtAt: number }
export type CommitsBuildStatus = 'built' | 'up-to-date' | 'off' | 'not-a-repo' | 'no-commits' | 'time-cap' | 'error';
/** Numbers only (it is banked as an event): never a hash, path or message. */
export interface CommitsBuildResult { status: CommitsBuildStatus; /** commits indexed after this build */ commits: number; weeks: number; ms: number; incremental: boolean; /** commits read from git by this build */ added: number }

export interface BuildCommitDocsOpts { env?: NodeJS.ProcessEnv; projectDir?: string; runGit?: RunGit; now?: () => number; capMs?: number }
const result = (status: CommitsBuildStatus, t0: number, now: () => number, extra: Partial<CommitsBuildResult> = {}): CommitsBuildResult => ({ status, commits: 0, weeks: 0, ms: Math.max(0, now() - t0), incremental: false, added: 0, ...extra });

function readState(root: string): CommitsState | null {
  try { const s = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8')); return s && s.v === 1 && typeof s.last === 'string' && typeof s.toplevel === 'string' && s.weekCounts && typeof s.weekCounts === 'object' ? s as CommitsState : null; } catch { return null; }
}
function writeIfChanged(file: string, text: string): void {
  try { if (fs.readFileSync(file, 'utf8') === text) return; } catch { /* new */ }
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text); fs.renameSync(tmp, file);
}

/**
 * Build or update the weekly docs. First build: `git log --no-merges --since=<days> -n <max>`; later builds ask for `<last>..HEAD` only and rewrite
 * only the affected weeks. Lever off ⇒ `status:'off'` and NO runGit call and NO fs access. Never throws; a hung git call is cut by the time cap
 * (nothing is written after the cap fired; the state is not advanced, so the next kick retries).
 */
export async function buildCommitDocs(o: BuildCommitDocsOpts = {}): Promise<CommitsBuildResult> {
  const env = o.env ?? process.env; const now = o.now ?? Date.now; const t0 = now();
  if (!commitsEnabled(env)) return result('off', t0, now);
  const runGit = o.runGit ?? (o.projectDir ? makeRunGit(o.projectDir, env) : null);
  if (!runGit) return result('not-a-repo', t0, now);
  let cancelled = false; let timer: NodeJS.Timeout | undefined;
  const capped = new Promise<CommitsBuildResult>((resolve) => { timer = setTimeout(() => { cancelled = true; resolve(result('time-cap', t0, now)); }, o.capMs ?? COMMITS_BUILD_CAP_MS); timer.unref?.(); });
  const work = run(env, runGit, now, t0, () => cancelled).catch((): CommitsBuildResult => result('error', t0, now));
  try { return await Promise.race([work, capped]); } finally { if (timer) clearTimeout(timer); }
}

async function run(env: NodeJS.ProcessEnv, runGit: RunGit, now: () => number, t0: number, stop: () => boolean): Promise<CommitsBuildResult> {
  let top = ''; try { top = (await runGit(['rev-parse', '--show-toplevel'])).trim(); } catch { /* not a repo / git missing */ }
  if (!top || stop()) return result('not-a-repo', t0, now);
  let head = ''; try { head = (await runGit(['rev-parse', 'HEAD'])).trim().toLowerCase(); } catch { /* no commits yet */ }
  if (!/^[0-9a-f]{40,64}$/.test(head) || stop()) return result('no-commits', t0, now);
  const root = commitDocsRoot(env, top); const days = commitsDays(env); const max = commitsMax(env);
  const prior = readState(root);
  if (prior && prior.last === head && prior.toplevel === top) return result('up-to-date', t0, now, { commits: Object.values(prior.weekCounts).reduce((a, b) => a + b, 0), weeks: Object.keys(prior.weekCounts).length, incremental: true });

  let incremental = !!prior && prior.toplevel === top; let recs: CommitRec[] = [];
  if (incremental) {
    try { recs = parseGitLog(await runGit(['log', '--no-merges', '--date=short', '-n', String(max), '--name-only', LOG_FORMAT, `${prior!.last}..HEAD`])); }
    catch { incremental = false; }                                         // the last indexed commit is gone (rebase / gc): rebuild from scratch
  }
  if (!incremental) recs = parseGitLog(await runGit(['log', '--no-merges', '--date=short', `--since=${days} days ago`, '-n', String(max), '--name-only', LOG_FORMAT]));
  if (stop()) return result('time-cap', t0, now);

  const fresh = new Map<string, CommitBlock[]>();
  for (const c of recs) { const k = isoWeekKey(c.date); (fresh.get(k) ?? fresh.set(k, []).get(k)!).push(formatCommitBlock(c)); }

  const counts: Record<string, number> = incremental ? { ...prior!.weekCounts } : {};
  for (let s = 0; s < COMMITS_SHARDS; s++) fs.mkdirSync(path.join(root, String(s).padStart(2, '0')), { recursive: true });
  const fileOf = (k: string): string => path.join(root, weekShard(k), `${k}.md`);
  for (const [k, blocks] of fresh) {
    let old: CommitBlock[] = []; if (incremental) { try { old = parseWeekDoc(fs.readFileSync(fileOf(k), 'utf8')); } catch { /* new week */ } }
    const merged = mergeBlocks(blocks, old);
    if (stop()) return result('time-cap', t0, now);
    writeIfChanged(fileOf(k), renderWeekDoc(k, merged)); counts[k] = merged.length;
  }
  // A full rebuild drops weeks it did not produce; every build drops weeks older than the window.
  const cutoffKey = isoWeekKey(new Date(now() - days * 86400000).toISOString().slice(0, 10));
  for (let s = 0; s < COMMITS_SHARDS; s++) {
    const dir = path.join(root, String(s).padStart(2, '0'));
    let names: string[] = []; try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      const m = /^(\d{4}-W\d\d)\.md$/.exec(n); if (!m) continue;
      if ((!incremental && !fresh.has(m[1]!)) || m[1]! < cutoffKey) { try { fs.rmSync(path.join(dir, n), { force: true }); } catch { /* best effort */ } delete counts[m[1]!]; }
    }
  }
  if (stop()) return result('time-cap', t0, now);
  const state: CommitsState = { v: 1, toplevel: top, last: head, days, max, weekCounts: counts, builtAt: now() };
  writeIfChanged(path.join(root, 'state.json'), JSON.stringify(state));
  return result('built', t0, now, { commits: Object.values(counts).reduce((a, b) => a + b, 0), weeks: Object.keys(counts).length, incremental, added: recs.length });
}
