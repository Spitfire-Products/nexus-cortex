/**
 * Prompt-time RECALL — the built-in UserPromptSubmit context source (2026-12-05; spec docs/RECALL_STANDING_RULES_SPEC.md §3).
 *
 * For an INTERACTIVE session it ranks this machine's memory/skills/knowledge against the operator's prompt with sgrep (ripgrep BM25 +
 * local embeddings; `<CORTEX_HOME|~>/.cortex/bin/sgrep`, installed by `cortex tools install`; a lexical scan when it is absent) and queues the
 * top hits as hook context. It rides SessionHooks' existing delivery — the frozen per-message `hookContextByUuid` channel, identical bytes on
 * every later request, 20k-char cap — so it adds NO new prefix-mutation path: never the system prompt, the tools array, earlier messages or
 * thinking. Because that context stays attached to its prompt for the whole session, the cost is bounded here: per-session injection cap,
 * per-file cooldown, a character budget per injection, and a harness-specific score floor.
 *
 * DARK: CORTEX_RECALL === 'true' only; in no profile bundle. Off ⇒ nothing is read, spawned or queued. Everything fails open (never throws).
 * 2026-12-07 (port of the fixes made to the reference recall script): big memory dirs are SHARDED (sgrep rebuilds a whole directory index when any file in it changes,
 * ~11 s for 560 memories — recall returned nothing right after a memory write; a shard re-indexes in ~1 s), a call that outlives its budget is answered by
 * a pure-TS lexical ranker (never a stalled prompt), machine text is stripped from the query, and retired checkpoints are never injected.
 * Scoring mirrors that reference script: (semantic + 0.02·min(bm25,40)) × weight — ABSOLUTE (sgrep's `fused` is relative to
 * each corpus's own top hit, so every corpus's #1 would look equal).
 */
import { createHash } from 'crypto';
import { execFile, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { defaultCanonStore } from 'nexus-canon';
import { buildCommitDocs, commitDocsDirFor, commitsEnabled, findGitToplevel, type CommitsBuildResult, type RunGit } from './commitDocs.js';
import type { LibrarySlotHit, LibrarySlotOutcome } from '../config/projectLibrary.js';

export interface RecallHit { label: 'memory' | 'peer-memory' | 'skill' | 'knowledge' | 'history' | 'commits'; /** display label when it differs from `label` (a CORTEX_RECALL_EXTRA_DIRS entry) */ tag?: string; file: string; abs: string; start: number; end: number; score: number; text: string; name?: string }
export interface Corpus { label: RecallHit['label']; /** display label (extra dirs) */ tag?: string; dir: string; weight: number; /** a staged checkpoint directory: searched only when the prompt asks for a resume */ checkpoint?: boolean }

export const recallEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.CORTEX_RECALL === 'true';
const num = (v: string | undefined, d: number, min = 0): number => { const n = Number(v); return Number.isFinite(n) && n >= min ? n : d; };
/** 0.85 → 0.80 (2026-12-07): scores are lower inside the small memory shards (the bm25 part depends on corpus statistics). Measured on the labelled set: first-hit 28/37 flat from 0.60 to 0.80 but 27/37 at 0.85; 0/8 negatives at every floor (they top out at 0.51). */
export const DEFAULT_MIN_SCORE = 0.65;   // 12-08 field: correct hits on both Macs scored 0.72–0.73 on typed questions; 0.8 dropped them
export const recallMinScore = (env: NodeJS.ProcessEnv = process.env): number => num(env.CORTEX_RECALL_MIN_SCORE, DEFAULT_MIN_SCORE);
export const recallMaxInjections = (env: NodeJS.ProcessEnv = process.env): number => Math.floor(num(env.CORTEX_RECALL_MAX, 6, 1));
/** Whole injected block (intro + 3 hits). 1400 -> 2400 (2026-12-08): each hit now carries a ~350-char passage on top of its path + description (3 x ~(120 header + 300 desc + 350 passage) + the intro); 1400 held only the pointers. */
const MAX_CHARS_PER_INJECTION = 2400;
/** Per-hit budget for the matched passage (operator 12-08: of 18 pointers injected an agent opened ZERO files, so the substance rides in the block). */
const PASSAGE_CHARS = 350;
const MIN_PASSAGE_CHARS = 60;
const TOP_K = 3;
const COOLDOWN_PROMPTS = 10;
/** An isolated #1 hit is injected below the full floor when it is at least this good AND this far ahead of the runner-up (see RecallSession.choose). */
export const ISOLATED_MIN_SCORE = 0.65;
export const ISOLATED_MIN_GAP = 0.4;

/** How long recall waits for sgrep before answering lexically (the whole call, all corpora). */
// 2026-12-08 field measurement (Intel Mac client, WARM index): the sgrep pass over 17 memory shards + skills + knowledge takes ~2.8 s, so a 2.5 s
// budget lost EVERY prompt to the lexical fallback by ~0.3 s. 5 s keeps the better ranker on slow machines; fast machines answer in well under 1 s.
export const SGREP_BUDGET_MS = 5000;
/** The per-sgrep-process cap (a killed cold build is finished detached by warmSgrep). */
export const SGREP_TIMEOUT_MS = 6000;
/** The lexical ranker's injection floor: it has no embeddings, so only a near-complete, head-weighted match counts. Measured on the labelled set: 1.05 still fires 1/8 negatives (1.08), 1.10 fires 0/8. */
export const LEXICAL_MIN_SCORE = 1.1;
const LEXICAL_MIN_COVERAGE = 0.55;
/** A memory directory with at least this many .md files is staged into MEMORY_SHARDS shard directories (one changed file re-indexes one shard). */
export const SHARD_MIN_FILES = 80;
export const MEMORY_SHARDS = 16;
const SGREP_CONCURRENCY = 8;

/** Session-history corpus (2026-12-08): small markdown projected from the user's OWN canon store by `nexus-canon history-docs`. Ranked below curated memory. */
export const HISTORY_WEIGHT = 0.85;
/** History hits are scored by how much of the question's vocabulary the excerpt carries, capped under curated memory (a curated memory scores >= 1). */
export const HISTORY_SCORE_CAP = 0.90;
export const HISTORY_MIN_COVERAGE = 0.55;
/** At most this many of the injected slots may be session history, so it cannot crowd out memory. */
export const HISTORY_MAX_SLOTS = 1;
/** Git commit-message corpus (CORTEX_RECALL_COMMITS, dark): a raw record like session history, ranked below memory (1.0) and skills (0.8). */
export const COMMITS_WEIGHT = 0.55;
/** A commit hit is scored like a history hit (term coverage of the best single commit block) but capped lower, so it never outranks curated memory or history. */
export const COMMITS_SCORE_CAP = 0.80;
/** Raw records (session history, commit messages) share this many of the injected slots. */
export const RAW_MAX_SLOTS = HISTORY_MAX_SLOTS;
/** The commit build is re-checked at most this often by the prompt path (the session-start warm also checks once). */
export const COMMITS_KICK_INTERVAL_MS = 10 * 60_000;
const isRaw = (label: RecallHit['label'] | Corpus['label']): boolean => label === 'history' || label === 'commits';
/** Weight of a CORTEX_RECALL_EXTRA_DIRS directory. */
export const EXTRA_DIR_WEIGHT = 0.72;
const off = (v: string | undefined): boolean => /^(0|false|off|no)$/i.test(String(v ?? '').trim());
/** `CORTEX_RECALL_HISTORY` (default on while CORTEX_RECALL is on): `false` turns the history corpus and its background builder off. */
export const historyEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => !off(env.CORTEX_RECALL_HISTORY);
/** The canon store on this machine (`<store>/native` exists), or null. Nothing in recall touches canon when there is none. */
export function canonStoreDir(env: NodeJS.ProcessEnv = process.env): string | null {
  try { const s = defaultCanonStore(env); return fs.statSync(path.join(s, 'native')).isDirectory() ? s : null; } catch { return null; }
}
const recallHome = (env: NodeJS.ProcessEnv): string => env.CORTEX_HOME || env.HOME || os.homedir();
/** Where the history docs live: `CORTEX_RECALL_HISTORY_DIR`, else `<home>/.cache/nexus-canon/history`. */
export const historyDocsDir = (env: NodeJS.ProcessEnv = process.env): string => env.CORTEX_RECALL_HISTORY_DIR?.trim() || path.join(recallHome(env), '.cache', 'nexus-canon', 'history');
/** Only turns newer than this many days are projected (bounds the first build's disk use). */
export const historyDays = (env: NodeJS.ProcessEnv = process.env): number => Math.floor(num(env.CORTEX_RECALL_HISTORY_DAYS, 180, 1));

const MACHINE_TEXT = /<system-reminder>[\s\S]*?<\/system-reminder>|<task-notification>[\s\S]*?<\/task-notification>|<local-command-[a-z]+>[\s\S]*?<\/local-command-[a-z]+>|<command-[a-z]+>[\s\S]*?<\/command-[a-z]+>/g;
/** A background-task notice or a hook reminder is not a question (12-07: one matched an unrelated bench skill for "Release ... progress"): drop those blocks. */
export function stripMachineText(prompt: string): string { return (prompt ?? '').replace(MACHINE_TEXT, ' ').trim(); }

/** Prompts that never get recall: too short (after machine text is stripped), or the repeating poll/cron prompts of scheduled agents. */
export function shouldRecallPrompt(prompt: string, source: string | null | undefined): boolean {
  const p = stripMachineText(prompt);
  if (p.length < 20) return false;
  if (source === 'schedule') return false;
  // The scheduler wraps its prompts as `[scheduled [mail poll]] [mail poll] …` (field 12-07: all 6 trial injections were keyed on that
  // boilerplate because the old pattern only matched a prompt that STARTS with the bare tag).
  const poll = /^(\[scheduled\b[^\n]{0,80}?\]\]?\s*)?\[(idle cache-warm|session-monitor|desktop-feedback loop|mail poll|self-check|wake-check|resume-check)/i;
  if (/^\[scheduled\b/i.test(p)) return false;
  if (poll.test(p) || poll.test((prompt ?? '').trim()) || /^\[SYSTEM NOTIFICATION/.test(p)) return false;
  return true;
}

/** A memory whose own header says HISTORY ONLY / SUPERSEDED is a retired checkpoint: it must never outrank its successor (field 12-06). */
export function isHistoryOnly(file: string): boolean {
  try { const fd = fs.openSync(file, 'r'); try { const buf = Buffer.alloc(1500); const n = fs.readSync(fd, buf, 0, 1500, 0); return /HISTORY ONLY|SUPERSEDED/.test(buf.toString('utf8', 0, n)); } finally { fs.closeSync(fd); } } catch { return false; }
}

/** A session checkpoint: this harness's `session-resume-*` or another session's compaction file `resume-<8 hex>-…`. */
export const isCheckpointName = (b: string): boolean => b.startsWith('session-resume-') || /^resume-[0-9a-f]{8}-/.test(b);
export const CHECKPOINT_SHARD = 'ckpt';

export function recallWeight(label: Corpus['label'], file: string): number {
  const b = path.basename(file);
  if (label === 'skill' || label === 'knowledge' || label === 'history' || label === 'commits') return 1;
  if (isHistoryOnly(file)) return 0.45;
  if (/^resume-[0-9a-f]{8}-/.test(b)) return 0.45;                // another session's compaction checkpoint (field 12-07: ranked #1 for the wrong session)
  if (b.startsWith('session-resume-')) return 0.7;               // history: its lessons live in the topic memories
  if (b === 'ARCHIVE_INDEX.md' || b === 'MEMORY.md' || b === 'MEMORY.archive.md') return 0.8;
  if (/^(feedback|reference|project|stdb-|workspace-)/.test(b)) return 1.06;
  return 1;
}

export const absoluteScore = (semantic: number, bm25: number): number => semantic + 0.02 * Math.min(bm25, 40);

/**
 * Copy every SKILL.md (symlinks followed) into ONE flat dir under the recall cache and index THAT. Indexing the real skill dirs failed on Linux (the
 * static sgrep cannot dlopen its tree-sitter parsers for the .py/.js/.sh files inside skills, so it printed nothing, silently), skipped symlinked
 * dirs, and pulled changelogs/scripts as noise. Each staged skill keeps a `.src` file with the real path; parseSgrep remaps hits to it.
 */
export function stageSkills(home: string, extraSkillRoots: string[] = []): string | null {
  const stage = path.join(home, '.cache', 'sgrep-recall', 'skills-md');
  const found = new Map<string, string>(); const names = new Set<string>(); const hashes = new Set<string>();
  // extra skills roots (`skills=<dir>` entries of CORTEX_RECALL_EXTRA_DIRS) rank after the two built-in ones when a skill name repeats
  for (const root of [path.join(home, '.claude', 'skills'), path.join(home, '.cortex', 'skills'), ...extraSkillRoots]) {
    let entries: string[] = []; try { entries = fs.readdirSync(root).sort(); } catch { continue; }
    for (const n of entries) {
      try { const f = path.join(root, n, 'SKILL.md'); if (fs.statSync(f).isFile() && !names.has(n)) {
          const h = createHash('md5').update(fs.readFileSync(f)).digest('hex'); // one per NAME and per CONTENT (cortex == nexus-cortex-harness byte for byte)
          if (hashes.has(h)) continue; hashes.add(h); names.add(n); found.set(n, fs.realpathSync(f));
        } } catch { /* not a skill */ }
    }
  }
  if (!found.size) return null;
  try {
    fs.mkdirSync(stage, { recursive: true });
    for (const [n, real] of found) {
      const d = path.join(stage, n); const dst = path.join(d, 'SKILL.md'); const st = fs.statSync(real);
      let fresh = false; try { const t = fs.statSync(dst); fresh = t.size === st.size && t.mtimeMs === st.mtimeMs; } catch { /* missing */ }
      if (!fresh) { fs.mkdirSync(d, { recursive: true }); fs.copyFileSync(real, dst); fs.utimesSync(dst, st.atime, st.mtime); fs.writeFileSync(path.join(d, '.src'), real); }
    }
    for (const e of fs.readdirSync(stage)) if (!found.has(e)) fs.rmSync(path.join(stage, e), { recursive: true, force: true });
    return stage;
  } catch { return null; }
}

/**
 * sgrep's index is all-or-nothing per directory: when any file changes, EVERY file is re-chunked and re-embedded (~11 s for 557 memories), so recall
 * found nothing for the prompt that followed a memory write. Stage a big directory into MEMORY_SHARDS shard directories (hash of the file NAME; copies
 * keep mtime; a `.srcdir` file per shard names the real directory; stale copies are removed) and index those instead: a changed file dirties ONE shard
 * (~1 s). Same layout as the reference recall script (`<cache>/mem-shards/<md5(realpath)[:8]>/NN`). Any staging failure ⇒ the real directory.
 */
export function stageMemory(dir: string, home: string, shards: number = MEMORY_SHARDS): string[] {
  let names: string[];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.md') && !isConflictFile(f)).sort(); } catch { return [dir]; }
  // Checkpoints (session-resume-*, resume-<session>-*) are huge and quote everything, so their chunks took sgrep's top-n slots and pushed the
  // small memory that answers the question out of the result (field 12-08: 3 of 3 top slots = its own checkpoint). They get their OWN staged
  // directory (`ckpt`), which is only searched when the prompt asks for a resume.
  const ckpt = names.filter(isCheckpointName);
  const small = names.length < SHARD_MIN_FILES || shards < 2;
  if (small && !ckpt.length) return [dir];
  if (small) shards = 1;
  if (ckpt.length) names = names.filter((f) => !isCheckpointName(f));
  try {
    const root = path.join(home, '.cache', 'sgrep-recall', 'mem-shards', createHash('md5').update(fs.realpathSync(dir)).digest('hex').slice(0, 8));
    const want = new Map<number, Set<string>>(); const n = BigInt(Math.max(1, shards));
    for (const f of names) { const k = Number(BigInt('0x' + createHash('md5').update(f).digest('hex')) % n); (want.get(k) ?? want.set(k, new Set()).get(k)!).add(f); }
    const out: string[] = [];
    if (ckpt.length || fs.existsSync(path.join(root, CHECKPOINT_SHARD))) want.set(shards, new Set(ckpt));
    for (let k = 0; k <= shards; k++) {
      if (k === shards && !want.has(k)) continue;
      const sd = path.join(root, k === shards ? CHECKPOINT_SHARD : String(k).padStart(2, '0')); const fs_ = want.get(k) ?? new Set<string>();
      if (!fs_.size && !fs.existsSync(sd)) continue;
      fs.mkdirSync(sd, { recursive: true });
      const marker = path.join(sd, '.srcdir'); let cur = ''; try { cur = fs.readFileSync(marker, 'utf8'); } catch { /* new shard */ }
      if (cur !== dir) fs.writeFileSync(marker, dir);
      for (const f of fs_) {
        const src = path.join(dir, f); const dst = path.join(sd, f); const st = fs.statSync(src);
        let fresh = false; try { const t = fs.statSync(dst); fresh = t.size === st.size && Math.abs(t.mtimeMs - st.mtimeMs) < 1; } catch { /* missing */ }
        if (!fresh) { fs.copyFileSync(src, dst); fs.utimesSync(dst, st.atimeMs / 1000, st.mtimeMs / 1000); }
      }
      for (const e of fs.readdirSync(sd)) if (e.endsWith('.md') && !fs_.has(e)) fs.rmSync(path.join(sd, e), { force: true });
      if (fs_.size) out.push(sd);
    }
    return out.length ? out : [dir];
  } catch { return [dir]; }
}

/** A path inside a staged shard → the real memory file (anything else is returned unchanged). */
function realMemoryPath(abs: string, cache: Map<string, string | null> = new Map()): string {
  const d = path.dirname(abs); let src = cache.get(d);
  if (src === undefined) { try { src = fs.readFileSync(path.join(d, '.srcdir'), 'utf8').trim() || null; } catch { src = null; } cache.set(d, src); }
  return src ? path.join(src, path.basename(abs)) : abs;
}

/** This machine's corpora, OWN harness store first: ~/.cortex/memory + <project>/.cortex/memory (1.0); the Claude Code peer's stores lower. */
export function discoverCorpora(env: NodeJS.ProcessEnv = process.env, projectDir?: string): Corpus[] {
  const home = env.CORTEX_HOME || env.HOME || os.homedir();
  const out: Corpus[] = []; const seen = new Set<string>();
  const add = (label: Corpus['label'], dir: string, weight: number) => {
    try {
      if (!fs.statSync(dir).isDirectory()) return;
      const real = fs.realpathSync(dir); if (seen.has(real)) return; seen.add(real);
      if (label === 'memory' || label === 'peer-memory') { for (const d of stageMemory(dir, home)) out.push(path.basename(d) === CHECKPOINT_SHARD ? { label, dir: d, weight, checkpoint: true } : { label, dir: d, weight }); return; }   // big stores: shards
      out.push({ label, dir, weight });
    } catch { /* absent */ }
  };
  add('memory', path.join(home, '.cortex', 'memory'), 1);
  if (projectDir) add('memory', path.join(projectDir, '.cortex', 'memory'), 1);
  try {
    const root = path.join(home, '.claude', 'projects');
    for (const d of fs.readdirSync(root).sort()) add('peer-memory', path.join(root, d, 'memory'), 0.6);
  } catch { /* none */ }
  const extras = extraDirs(env);
  const staged = stageSkills(home, extras.filter(isSkillsEntry).map((x) => x.dir)); if (staged) add('skill', staged, 0.8);
  for (const x of extras) { if (isSkillsEntry(x)) continue; try { if (!fs.statSync(x.dir).isDirectory()) continue; const real = fs.realpathSync(x.dir); if (seen.has(real)) continue; seen.add(real); out.push({ label: 'knowledge', tag: x.tag, dir: x.dir, weight: EXTRA_DIR_WEIGHT }); } catch { /* absent */ } }
  if (historyEnabled(env) && canonStoreDir(env)) for (const dir of historyShardDirs(historyDocsDir(env))) out.push({ label: 'history', dir, weight: HISTORY_WEIGHT });
  // Commit messages of the repository containing the project (dark: nothing is touched unless CORTEX_RECALL_COMMITS=true; the docs are built in the background).
  const commitRoot = commitDocsDirFor(env, projectDir); if (commitRoot) for (const dir of historyShardDirs(commitRoot)) out.push({ label: 'commits', dir, weight: COMMITS_WEIGHT });
  return out;
}

/** A markdown file a sync tool set aside after a merge conflict: a dot-segment of its name contains `-conflict` (`note.sync-conflict.md`, `note.sync-conflict-1.md`). Never recalled. */
export function isConflictFile(name: string): boolean { return /\.[^./\\]*-conflict[^./\\]*(?=\.|$)/.test(path.basename(name)); }

/** `skills=<dir>` / `skill=<dir>` in CORTEX_RECALL_EXTRA_DIRS: a skills ROOT (each subfolder holds a SKILL.md), not a knowledge directory. */
const isSkillsEntry = (x: { tag?: string }): boolean => x.tag === 'skills' || x.tag === 'skill';

/** `CORTEX_RECALL_EXTRA_DIRS`: extra directories, separated by the platform path delimiter; each entry `label=dir` or just `dir`. Knowledge
 *  directories are searched as written (the label is shown in the injected line); the reserved label `skills` (or `skill`) names an extra SKILLS root. */
export function extraDirs(env: NodeJS.ProcessEnv = process.env): Array<{ tag?: string; dir: string }> {
  const out: Array<{ tag?: string; dir: string }> = [];
  for (const raw of String(env.CORTEX_RECALL_EXTRA_DIRS ?? '').split(path.delimiter)) {
    const e = raw.trim(); if (!e) continue;
    const m = /^([A-Za-z][A-Za-z0-9_-]{1,31})=(.+)$/.exec(e);
    const dir = (m ? m[2]! : e).replace(/^~(?=$|[\\/])/, os.homedir());
    out.push(m ? { tag: m[1]!, dir } : { dir });
  }
  return out;
}

/** The history docs are written into shard directories `00`..`NN` (one changed session re-indexes one shard); those that hold anything are corpora. */
export function historyShardDirs(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((n) => /^\d\d$/.test(n)).sort().map((n) => path.join(dir, n))
      .filter((d) => { try { return fs.statSync(d).isDirectory() && fs.readdirSync(d).some((f) => f.endsWith('.md')); } catch { return false; } });
  } catch { return []; }
}

export function sgrepBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const home = env.CORTEX_HOME || env.HOME || os.homedir();
  const cands = [env.SGREP, path.join(home, '.cortex', 'bin', 'sgrep'), path.join(home, '.local', 'bin', 'sgrep'), '/usr/local/bin/sgrep'];
  for (const p of (env.PATH ?? '').split(path.delimiter)) if (p) cands.push(path.join(p, 'sgrep'));
  for (const c of cands) { try { if (c && fs.statSync(c).isFile()) { fs.accessSync(c, fs.constants.X_OK); return c; } } catch { /* next */ } }
  return null;
}

/** Parse `sgrep --json --explain` output into hits for one corpus (garbage → []). */
export function parseSgrep(stdout: string, corpus: Corpus): RecallHit[] {
  let rows: any[];
  try { rows = JSON.parse(stdout || '[]'); } catch { return []; }
  if (!Array.isArray(rows)) return [];
  const out: RecallHit[] = []; const srcdirs = new Map<string, string | null>();
  for (const r of rows) {
    if (!r || typeof r.path !== 'string' || isConflictFile(r.path)) continue;
    if (corpus.label === 'skill' && path.basename(r.path) !== 'SKILL.md') continue; // real skill parents also hold scripts/changelogs/personas: noise
    let abs = path.isAbsolute(r.path) ? r.path : path.join(corpus.dir, r.path);
    if (corpus.label === 'memory' || corpus.label === 'peer-memory') abs = realMemoryPath(abs, srcdirs);   // a hit in a staged shard → the real file, BEFORE the weight reads its header
    if (corpus.label === 'skill') { try { abs = fs.readFileSync(path.join(path.dirname(abs), '.src'), 'utf8').trim() || abs; } catch { /* unstaged */ } }
    const sc = r.scores ?? {};
    out.push({
      label: corpus.label, tag: corpus.tag, file: abs, abs, start: Number(r.start) || 0, end: Number(r.end) || 0, text: String(r.content ?? ''),
      score: round4(absoluteScore(Number(sc.semantic) || 0, Number(sc.bm25) || 0) * corpus.weight * recallWeight(corpus.label, abs)),
    });
  }
  return out;
}
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** Single-flight lock for the detached index build: true = this caller owns the build. A lock older than 150 s is stale (the builder is hard-capped at 120 s). */
const warmLockPath = (cacheDir: string, key: string): string => path.join(cacheDir, `warm-${createHash('md5').update(key).digest('hex').slice(0, 10)}.lock`);
/** Is some process (this one or another) building this corpus' index right now? A lock file younger than the 150 s staleness bound says yes. */
export function warmLockHeld(cacheDir: string, key: string, now = Date.now()): boolean { try { return now - fs.statSync(warmLockPath(cacheDir, key)).mtimeMs <= 150_000; } catch { return false; } }
export function tryWarmLock(cacheDir: string, key: string, now = Date.now()): { ok: boolean; release: () => void } {
  const lock = warmLockPath(cacheDir, key);
  const release = (): void => { try { fs.rmSync(lock, { force: true }); } catch { /* gone */ } };
  try {
    try { if (now - fs.statSync(lock).mtimeMs > 150_000) fs.rmSync(lock, { force: true }); } catch { /* none */ }
    fs.closeSync(fs.openSync(lock, 'wx'));
    return { ok: true, release };
  } catch { return { ok: false, release }; }
}

/** Corpus dir → settles when THIS process's detached build of it has exited (a build another process owns is seen through its lock file instead). */
const inflightWarm = new Map<string, Promise<void>>();
/** A cold index build (a big memory folder: ~11 s) outlives the 6 s query cap and a killed build never publishes, so it would never finish. On a timeout, finish it detached (one builder per corpus, hard-capped at 120 s) so the NEXT prompt is warm. Also the unit of warmRecall (session start). */
function warmSgrep(bin: string, corpus: Corpus, cacheDir: string): Promise<void> {
  const existing = inflightWarm.get(corpus.dir); if (existing) return existing;
  const p = new Promise<void>((resolve) => {
    try {
      const lock = tryWarmLock(cacheDir, corpus.dir); if (!lock.ok) return resolve();
      const child = spawn(bin, ['--json', '-n', '1', '--cache-dir', cacheDir, 'warm', corpus.dir], { detached: true, stdio: 'ignore' });
      const cap = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* done */ } }, 120_000); cap.unref();
      const done = (): void => { clearTimeout(cap); lock.release(); resolve(); };
      child.on('exit', done); child.on('error', done);
      child.unref();
    } catch { resolve(); }
  }).finally(() => { inflightWarm.delete(corpus.dir); });
  inflightWarm.set(corpus.dir, p);
  return p;
}

/** The first prompt may wait this long for a warm that is known to be running (steady-state budget is SGREP_BUDGET_MS). */
export const WARM_WAIT_MS = 6000;
/** Only this many prompts per process get the wait (a stale lock left by a crashed builder must not tax every prompt for 150 s). */
const WARM_WAITS_PER_PROCESS = 2;
let warmWaitsLeft = WARM_WAITS_PER_PROCESS;
export const _resetWarmStateForTests = (): void => { warmWaitsLeft = WARM_WAITS_PER_PROCESS; inflightWarm.clear(); warmed.clear(); lastCommitsKickAt = 0; };
const warmed = new Set<string>();

/** The `nexus-canon` bin script of the installed canon package (a sibling of this package's dependency), or null. */
export function resolveCanonBin(): string | null {
  const bin = (root: string): string | null => { const f = path.join(root, 'bin', 'nexus-canon.js'); try { return fs.statSync(f).isFile() ? f : null; } catch { return null; } };
  try { const u = (import.meta as { resolve?: (s: string) => string }).resolve?.('nexus-canon'); if (u) { const r = bin(path.dirname(path.dirname(fileURLToPath(u)))); if (r) return r; } } catch { /* fall through */ }
  try {
    let d = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 8; i++, d = path.dirname(d)) { const r = bin(path.join(d, 'node_modules', 'nexus-canon')); if (r) return r; }
  } catch { /* none */ }
  return null;
}

/**
 * Background build of the session-history docs from the user's canon store (`nexus-canon history-docs`, incremental). Detached, single-flight through the
 * warm lock, hard-capped at 120 s, never awaited by a prompt, every failure swallowed. No canon store on this machine, the lever off, or no node to run it
 * with ⇒ nothing happens. `done` settles when the builder has exited (tests; production ignores it).
 */
export function kickHistoryBuild(opts: { env?: NodeJS.ProcessEnv; spawnFn?: typeof spawn; canonBin?: string | null; nodeBin?: string } = {}): { started: boolean; done: Promise<void> } {
  const none = { started: false, done: Promise.resolve() };
  try {
    const env = opts.env ?? process.env;
    if (!historyEnabled(env)) return none;
    const store = canonStoreDir(env); if (!store) return none;
    const bin = opts.canonBin === undefined ? resolveCanonBin() : opts.canonBin; if (!bin) return none;
    const node = opts.nodeBin ?? (/(^|[\\/])node(\.exe)?$/i.test(process.execPath) ? process.execPath : 'node');
    const cacheDir = path.join(recallHome(env), '.cache', 'sgrep-recall'); fs.mkdirSync(cacheDir, { recursive: true });
    const lock = tryWarmLock(cacheDir, 'history-build'); if (!lock.ok) return none;
    const args = [bin, 'history-docs', '--store', store, '--out', historyDocsDir(env), '--max-age-days', String(historyDays(env)), '--budget-ms', '90000', '--quiet'];
    const done = new Promise<void>((resolve) => {
      try {
        const child = (opts.spawnFn ?? spawn)(node, args, { detached: true, stdio: 'ignore', env: { ...env, NODE_OPTIONS: '' } });
        const cap = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* done */ } }, 120_000); cap.unref();
        const fin = (): void => { clearTimeout(cap); lock.release(); resolve(); };
        child.on('exit', fin); child.on('error', fin); child.unref();
      } catch { lock.release(); resolve(); }
    });
    return { started: true, done };
  } catch { return none; }
}

/** When the prompt path last asked for a commit-docs build in this process (ms; 0 = never). */
let lastCommitsKickAt = 0;
export interface CommitsKickOpts { env?: NodeJS.ProcessEnv; projectDir?: string; /** injectable git (tests); default: the real read-only runner */ runGit?: RunGit; /** called with the numbers of a build that wrote docs */ onBuilt?: (r: CommitsBuildResult) => void; capMs?: number; nowMs?: number }
/**
 * Background build of the commit-message docs (commitDocs.ts). Unawaited by every caller, single-flight through the warm lock (one build per repository
 * across processes), hard-capped (60 s), every failure swallowed. Lever off, not inside a git repository, or a build already running ⇒ nothing
 * happens (and lever off touches no file and spawns nothing). `done` settles when the build has finished (tests; production ignores it).
 */
export function kickCommitsBuild(opts: CommitsKickOpts = {}): { started: boolean; done: Promise<void> } {
  const none = { started: false, done: Promise.resolve() };
  try {
    const env = opts.env ?? process.env;
    if (!commitsEnabled(env)) return none;
    const top = findGitToplevel(opts.projectDir); if (!top) return none;
    const cacheDir = path.join(recallHome(env), '.cache', 'sgrep-recall'); fs.mkdirSync(cacheDir, { recursive: true });
    const lock = tryWarmLock(cacheDir, `commits-build:${top}`); if (!lock.ok) return none;
    const done = buildCommitDocs({ env, projectDir: top, runGit: opts.runGit, capMs: opts.capMs })
      .then((r) => { if (r.status === 'built') { try { opts.onBuilt?.(r); } catch { /* observability only */ } } })
      .catch(() => { /* never throws into a prompt */ })
      .finally(() => lock.release());
    return { started: true, done };
  } catch { return none; }
}
/** kickCommitsBuild at most once per COMMITS_KICK_INTERVAL_MS per process (the prompt path and the session-start warm share it). */
export function maybeKickCommitsBuild(opts: CommitsKickOpts = {}): { started: boolean; done: Promise<void> } {
  const none = { started: false, done: Promise.resolve() };
  try {
    if (!commitsEnabled(opts.env ?? process.env)) return none;
    const t = opts.nowMs ?? Date.now(); if (lastCommitsKickAt && t - lastCommitsKickAt < COMMITS_KICK_INTERVAL_MS) return none;
    lastCommitsKickAt = t;
    return kickCommitsBuild(opts);
  } catch { return none; }
}

/**
 * Session-start warm (2026-12-08 field: the first prompt after a restart paid the index build and fell to the lexical fallback). Fire-and-forget:
 * builds every recall corpus' sgrep index detached (3 at a time, single-flight per corpus through the warm lock, so two processes never build the
 * same index), returns at once, never throws. Off when recall is off, in a delegated sub-agent (CORTEX_AGENT_MODE), without sgrep, or when this
 * process already warmed the same HOME + project. `done` settles when the builds have exited (tests; production ignores it).
 */
export function warmRecall(opts: { env?: NodeJS.ProcessEnv; projectDir?: string; sgrep?: string | null; corpora?: Corpus[]; runGit?: RunGit; onCommitsBuild?: (r: CommitsBuildResult) => void } = {}): { started: boolean; done: Promise<void> } {
  const none = { started: false, done: Promise.resolve() };
  try {
    const env = opts.env ?? process.env;
    if (!recallEnabled(env) || (env.CORTEX_AGENT_MODE ?? '').trim().toLowerCase() === 'true') return none;
    const bin = opts.sgrep === undefined ? sgrepBinary(env) : opts.sgrep; if (!bin) return none;
    const home = env.CORTEX_HOME || env.HOME || os.homedir(); const key = `${home}\0${opts.projectDir ?? ''}`;
    if (warmed.has(key)) return none; warmed.add(key);
    const done = new Promise<void>((resolve) => {
      setImmediate(() => {   // staging copies files: keep it off the constructor's synchronous path
        try {
          const commits = maybeKickCommitsBuild({ env, projectDir: opts.projectDir, runGit: opts.runGit, onBuilt: opts.onCommitsBuild });   // dark: a no-op unless CORTEX_RECALL_COMMITS=true
          const corpora = opts.corpora ?? discoverCorpora(env, opts.projectDir); if (!corpora.length) return resolve();
          const cacheDir = path.join(home, '.cache', 'sgrep-recall'); fs.mkdirSync(cacheDir, { recursive: true });
          if (commits.started) void commits.done.then(() => { try { for (const c of discoverCorpora(env, opts.projectDir)) if (c.label === 'commits') void warmSgrep(bin, c, cacheDir); } catch { /* best effort */ } });
          const queue = [...corpora];
          const settlers = new Map<string, () => void>();
          for (const c of corpora) if (!inflightWarm.has(c.dir)) inflightWarm.set(c.dir, new Promise<void>((r) => settlers.set(c.dir, r)));   // queued ⇒ already "warming" for a prompt that arrives now
          const hist = kickHistoryBuild({ env });   // docs for the NEXT prompt: the build runs behind, history shards that already exist are warmed with the rest
          if (hist.started) void hist.done.then(() => { try { for (const c of discoverCorpora(env, opts.projectDir)) if (c.label === 'history') void warmSgrep(bin, c, cacheDir); } catch { /* best effort */ } });
          const worker = async (): Promise<void> => { for (let c; (c = queue.shift());) { const mine = settlers.get(c.dir); if (mine) inflightWarm.delete(c.dir); try { await warmSgrep(bin, c, cacheDir); } catch { /* best effort */ } finally { mine?.(); } } };
          void Promise.all([worker(), worker(), worker()]).then(() => resolve(), () => resolve());
        } catch { resolve(); }
      });
    });
    return { started: true, done };
  } catch { return none; }
}

/** Wait (poll) until no recall corpus is being built by this or another process, at most `maxMs`. Spends one of the per-process waits. Returns whether a warm was running at arrival and the time waited. */
async function waitForWarm(corpora: Corpus[], cacheDir: string, maxMs: number): Promise<{ warm: boolean; waitedMs: number }> {
  const pending = (): boolean => corpora.some((c) => inflightWarm.has(c.dir) || warmLockHeld(cacheDir, c.dir));
  if (maxMs <= 0 || warmWaitsLeft <= 0 || !pending()) return { warm: false, waitedMs: 0 };
  warmWaitsLeft--; const t0 = Date.now();
  while (pending() && Date.now() - t0 < maxMs) await new Promise((r) => setTimeout(r, 60));
  return { warm: true, waitedMs: Date.now() - t0 };
}

function runSgrep(bin: string, query: string, corpus: Corpus, cacheDir: string, timeoutMs: number = SGREP_TIMEOUT_MS): Promise<RecallHit[]> {
  return new Promise((resolve) => {
    try {
      execFile(bin, ['--json', '--explain', '--cache-dir', cacheDir, '-n', '40',   // sgrep lists exact-identifier matches FIRST and cuts at -n; this caller re-ranks by its own absolute score, so it asks for plenty (field 12-08: the answering file was 10th behind 9 identifier hits)
        query, corpus.dir], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
        (err, stdout) => {
          if (!err) { const hits = parseSgrep(String(stdout), corpus); return resolve(corpus.label === 'history' ? rescoreHistory(hits, query, corpus.weight) : corpus.label === 'commits' ? rescoreCommits(hits, query, corpus.weight) : hits); }
          if ((err as NodeJS.ErrnoException & { killed?: boolean }).killed) warmSgrep(bin, corpus, cacheDir);   // cold index: finish the build behind, the caller already answered lexically
          resolve([]);
        });
    } catch { resolve([]); }
  });
}

/** The stemmed content words of a question (stop words out), the vocabulary a raw-record excerpt is scored against. */
function coverageTerms(query: string): Set<string> {
  const terms = new Set<string>();
  for (const t of tokenizeIdentifier((query ?? '').slice(0, 2000))) { if (t.length < 3 || STOP.has(t)) continue; const st = stemTerm(t); if (!STOP.has(st)) terms.add(st); }
  return terms;
}

/**
 * A history hit is scored by how much of the question's vocabulary its excerpt carries (sgrep's own score is relative to a tiny, repetitive corpus of
 * turns), capped under curated memory: 0.5 + 0.3·coverage + 0.1·(sgrep part). Below HISTORY_MIN_COVERAGE it is dropped. Terms are stemmed words.
 */
export function rescoreHistory(hits: RecallHit[], query: string, weight = HISTORY_WEIGHT): RecallHit[] {
  const terms = coverageTerms(query);
  if (terms.size < 2) return [];
  const out: RecallHit[] = [];
  for (const h of hits) {
    const have = new Set<string>(); for (const w of tokenizeIdentifier(h.text)) if (w.length >= 3) have.add(stemTerm(w));
    let n = 0; for (const t of terms) if (have.has(t)) n++;
    const cov = n / terms.size; if (cov < HISTORY_MIN_COVERAGE) continue;
    out.push({ ...h, score: round4(Math.min(HISTORY_SCORE_CAP, 0.5 + 0.3 * cov + 0.1 * Math.min(weight ? h.score / weight : h.score, 1))) });
  }
  return out;
}

/** `## <hash> <yyyy-mm-dd> <subject>` at the start of a line inside a commit week doc. */
const COMMIT_HEAD_LINE = /^## ([0-9a-f]{7,64}) (\d{4}-\d\d-\d\d)(?: |$)/;
interface CommitBlockSpan { text: string; /** lines before this block inside the chunk */ offset: number; hash?: string; date?: string }
/** A chunk of a commit week doc cut at its `## ` commit headings (a chunk that holds none is one block). */
function commitBlocks(text: string): CommitBlockSpan[] {
  const lines = text.split('\n'); const heads: number[] = [];
  lines.forEach((l, i) => { if (COMMIT_HEAD_LINE.test(l)) heads.push(i); });
  if (!heads.length) return [{ text, offset: 0 }];
  return heads.map((from, k) => { const m = COMMIT_HEAD_LINE.exec(lines[from]!)!; return { text: lines.slice(from, k + 1 < heads.length ? heads[k + 1] : lines.length).join('\n').trimEnd(), offset: from, hash: m[1], date: m[2] }; });
}
/**
 * A commit hit is scored on its best SINGLE commit block (a chunk can hold several commits; coverage spread over them would be a false match):
 * 0.5 + 0.3·coverage + 0.1·(sgrep part), capped at COMMITS_SCORE_CAP; below HISTORY_MIN_COVERAGE it is dropped. The hit is narrowed to that block
 * (text and line range), so its cite is exactly one commit. Same vocabulary rule as rescoreHistory: subjects are short and identifier-heavy, and an
 * exact identifier is a stemmed word here too (`/session/provision` → session, provision).
 */
export function rescoreCommits(hits: RecallHit[], query: string, weight = COMMITS_WEIGHT): RecallHit[] {
  const terms = coverageTerms(query);
  if (terms.size < 2) return [];
  const out: RecallHit[] = [];
  for (const h of hits) {
    let best: { b: CommitBlockSpan; cov: number } | null = null;
    for (const b of commitBlocks(h.text)) {
      const have = new Set<string>(); for (const w of tokenizeIdentifier(b.text)) if (w.length >= 3) have.add(stemTerm(w));
      let n = 0; for (const t of terms) if (have.has(t)) n++;
      const cov = n / terms.size; if (!best || cov > best.cov) best = { b, cov };
    }
    if (!best || best.cov < HISTORY_MIN_COVERAGE) continue;
    const start = h.start + best.b.offset; const lines = best.b.text.split('\n').length;
    out.push({ ...h, text: best.b.text, start, end: start + lines - 1, score: round4(Math.min(COMMITS_SCORE_CAP, 0.5 + 0.3 * best.cov + 0.1 * Math.min(weight ? h.score / weight : h.score, 1))) });
  }
  return out;
}

/** `commit <hash> <date>` when the excerpt lies inside ONE commit block of a week doc (its first line is the `## ` heading and it holds no other), else just `commit`. */
export function commitLabel(text: string): string {
  const t = String(text ?? '').replace(/^\s*---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '').replace(/^\s*# [^\n]*\n/, '').trimStart();
  const blocks = commitBlocks(t);
  const b = blocks[0]; if (blocks.length === 1 && b && b.hash && b.offset === 0) return `commit ${b.hash.slice(0, 10)} ${b.date}`;
  return 'commit';
}
/** The excerpt of a commit hit without its `## <hash> <date> ` heading marker (the cite already carries them). */
export function commitPassage(text: string): string { return String(text ?? '').replace(/^\s*## [0-9a-f]{7,64} \d{4}-\d\d-\d\d ?/, ''); }

const STOP = new Set(('the and for are but not you all can was with this that from have what how when then than them they will would should could into onto over under about after before ' +
  'again also been being does did done its it\'s our out own per via any may might must just only very more most some such each other which while where who whom whose your i\'ll let me to ' +
  'of in on at is be it as by or an do if we my so no see run use get set new old').split(' '));

/** Identifier → words: split on any non-alphanumeric (`-` `_` `.` `/` …) and on camelCase, lowercase. `release-restarts-ordered-by-home.md` → release, restarts, ordered, by, home, md. */
export function tokenizeIdentifier(s: string): string[] { return (s ?? '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z0-9]+/g) ?? []; }

const STEM_MEMO = new Map<string, string>();
/**
 * A deliberately light stemmer (applied to BOTH the query and the documents, so only consistency matters, not linguistic correctness): one plural rule
 * (-ies → y, -sses/-xes/-ches/-shes/-zes → drop es, else drop -s but never -ss/-us/-is), then at most ONE of -ing / -ed / -er (the base must keep ≥ 4
 * letters and a vowel, so `string`, `ring`, `order`, `server` are untouched; -er only on words of ≥ 7 letters), a doubled final consonant collapsed
 * (running → run; not l/s/z), and a final -e dropped from words of ≥ 5 letters (release / released / releases → releas). restarting, restarts,
 * restarted → restart; orders, ordered, ordering → order.
 */
export function stemTerm(w: string): string {
  const hit = STEM_MEMO.get(w); if (hit !== undefined) return hit;
  let x = w;
  if (x.length > 3) {
    if (x.endsWith('ies') && x.length > 4) x = x.slice(0, -3) + 'y';
    else if (/(?:sse|xe|che|she|ze)s$/.test(x)) x = x.slice(0, -2);
    else if (x.endsWith('s') && !/(?:ss|us|is)$/.test(x)) x = x.slice(0, -1);
  }
  const strip = (suffix: string, minLen: number): void => {
    if (x.length < minLen || !x.endsWith(suffix)) return;
    const base = x.slice(0, -suffix.length);
    if (base.length >= 4 && /[aeiouy]/.test(base)) x = base;
  };
  const before = x;
  strip('ing', 6); if (x === before) strip('ed', 5); if (x === before) strip('er', 7);
  if (x !== before && /([b-df-hj-kmnp-rtv-xy])\1$/.test(x)) x = x.slice(0, -1);
  if (x.length >= 5 && x.endsWith('e')) x = x.slice(0, -1);
  if (STEM_MEMO.size > 50_000) STEM_MEMO.clear();
  STEM_MEMO.set(w, x); return x;
}

/** The densest signal of a memory file: its NAME (file name sans .md, or the skill dir), and the frontmatter name / description lines. */
function strongText(file: string, t: string, isSkill: boolean): string {
  let out = isSkill ? path.basename(path.dirname(file)) : path.basename(file).replace(/\.md$/i, '');
  if (t.startsWith('---')) {
    const end = t.indexOf('\n---', 3); const fm = t.slice(3, end > 0 ? Math.min(end, 2000) : 1000);
    for (const l of fm.split('\n')) if (/^(?:name|description):/.test(l)) out += ' ' + l.slice(l.indexOf(':') + 1);
  }
  return out;
}
const STRONG_WEIGHT = 1.75; const HEAD_WEIGHT = 1.5;

/**
 * Recall WITHOUT sgrep, for when the sgrep path has not answered in time (it rebuilds an index after any file in it changed — exactly when something was
 * just learned). One pass over every corpus' .md files: rarity-weighted (idf) coverage of the query terms; terms match as STEMMED WORDS (restarting =
 * restarts, orders = ordered; identifiers split on - _ . and camelCase, so a file called `release-restarts-ordered-by-home` contributes its words);
 * a term in the file name or the frontmatter name/description counts 1.75x, one in the first 700 chars 1.5x; at least two matched terms, coverage ≥ 0.55.
 * Shard copies are read through to the real file.
 * Scores sit on the same scale as the sgrep path (so weights compose) but the CALLER applies the stricter LEXICAL_MIN_SCORE.
 */
export function lexicalRank(query: string, corpora: Corpus[], maxFiles = 4000): RecallHit[] {
  const rawQ = (query ?? '').slice(0, 2000); const qset = new Set<string>(); const compound: string[] = [];
  for (const t of tokenizeIdentifier(rawQ)) { if (t.length < 3 || STOP.has(t)) continue; const st = stemTerm(t); if (!STOP.has(st)) qset.add(st); }
  for (const c of rawQ.toLowerCase().match(/[a-z0-9][a-z0-9_.-]{2,}/g) ?? []) if (/\d/.test(c) && /[_.-]/.test(c) && !STOP.has(c)) compound.push(c);   // 4.141.12, abc-123: matched as written
  const terms = [...qset, ...new Set(compound)];
  if (terms.length < 2) return [];
  interface Doc { corpus: Corpus; abs: string; hit: Set<string>; head: Set<string>; strong: Set<string>; t: string }
  const docs: Doc[] = []; const srcdirs = new Map<string, string | null>(); let seen = 0;
  const scan = (text: string, into: Set<string>): void => { for (const w of tokenizeIdentifier(text)) { if (w.length < 3) continue; const st = stemTerm(w); if (qset.has(st)) into.add(st); } };
  const walk = (corpus: Corpus, dir: string): void => {
    let ents: fs.Dirent[]; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (seen > maxFiles) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(corpus, p); continue; }
      if (!e.name.endsWith('.md') || isConflictFile(e.name) || (corpus.label === 'skill' && e.name !== 'SKILL.md')) continue;
      seen++;
      let raw: string; try { raw = fs.readFileSync(p, 'utf8').slice(0, 120_000); } catch { continue; }
      let abs = p;
      if (corpus.label === 'memory' || corpus.label === 'peer-memory') abs = realMemoryPath(p, srcdirs);
      else if (corpus.label === 'skill') { try { abs = fs.readFileSync(path.join(dir, '.src'), 'utf8').trim() || p; } catch { /* unstaged */ } }
      const t = raw.toLowerCase(); const hit = new Set<string>(); const head = new Set<string>(); const strong = new Set<string>();
      scan(raw, hit); scan(raw.slice(0, 700), head); scan(strongText(p, raw, corpus.label === 'skill'), strong);
      for (const c of compound) { if (t.includes(c)) hit.add(c); if (t.slice(0, 700).includes(c)) head.add(c); }
      for (const x of strong) { hit.add(x); head.add(x); }
      docs.push({ corpus, abs, hit, head, strong, t });
    }
  };
  for (const c of corpora) walk(c, c.dir);
  if (!docs.length) return [];
  const N = docs.length; const idf = new Map<string, number>();
  for (const x of terms) { const df = docs.reduce((n, d) => n + (d.hit.has(x) ? 1 : 0), 0); idf.set(x, Math.log(1 + (N - df + 0.5) / (df + 0.5))); }
  const tot = [...idf.values()].reduce((a, b) => a + b, 0) || 1;
  const out: RecallHit[] = [];
  for (const d of docs) {
    if (d.hit.size < 2) continue;
    let cov = 0; for (const x of d.hit) cov += (idf.get(x) ?? 0) * (d.strong.has(x) ? STRONG_WEIGHT : d.head.has(x) ? HEAD_WEIGHT : 1);
    cov /= tot; if (cov < LEXICAL_MIN_COVERAGE) continue;
    const first = [...d.hit].sort((a, b) => (idf.get(b) ?? 0) - (idf.get(a) ?? 0))[0]!; const i = Math.max(0, d.t.indexOf(first)); const ln = d.t.slice(0, i).split('\n').length;
    out.push({ label: d.corpus.label, tag: d.corpus.tag, file: d.abs, abs: d.abs, start: ln, end: ln + 8, text: d.t.slice(Math.max(0, i - 80), i + 220),
      score: round4(Math.min(1.25, 0.6 + 0.42 * cov) * d.corpus.weight * recallWeight(d.corpus.label, d.abs)) });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 12);
}

/** One corpus, no floor: the lexical ranker over a single directory (kept for callers/tests that rank one store). */
export function lexicalHits(query: string, corpus: Corpus, maxFiles = 4000): RecallHit[] { return lexicalRank(query, [corpus], maxFiles).slice(0, 6); }

function description(abs: string): string {
  try {
    for (const l of fs.readFileSync(abs, 'utf8').split('\n').slice(0, 14)) {
      if (l.startsWith('description:')) return l.slice(12).trim().replace(/^["']|["']$/g, '').slice(0, 300);
      if (/^#{1,2} /.test(l)) break;
    }
  } catch { /* none */ }
  return '';
}
function frontName(abs: string): string | undefined {
  try { for (const l of fs.readFileSync(abs, 'utf8').split('\n').slice(0, 14)) if (l.startsWith('name:')) return l.slice(5).trim().replace(/^["']|["']$/g, ''); } catch { /* none */ }
  return undefined;
}

/** Best hit per real file, same-subject (frontmatter name) dedupe across stores — the harness's OWN store wins (it is listed first). */
export function mergeHits(parts: RecallHit[][]): RecallHit[] {
  const byFile = new Map<string, RecallHit>();
  for (const h of parts.flat()) {
    let key: string; try { key = fs.realpathSync(h.abs); } catch { key = h.abs; }
    const cur = byFile.get(key); if (!cur || h.score > cur.score) byFile.set(key, h);
  }
  const bySubject = new Map<string, RecallHit>();
  for (const h of [...byFile.values()].sort((a, b) => b.score - a.score)) {
    h.name = frontName(h.abs);
    const k = h.name ? `${path.basename(h.abs) === 'SKILL.md' ? 'skill' : 'mem'}:${h.name}` : h.abs;
    if (!bySubject.has(k)) bySubject.set(k, h);
  }
  return [...bySubject.values()].sort((a, b) => b.score - a.score);
}

/** 'sgrep-partial' = the budget ran out with some corpora answered: their semantic hits are kept, the unanswered curated corpora are covered lexically. */
export type RecallMode = 'sgrep' | 'sgrep-partial' | 'lexical-fallback';
export interface RecallQueryOpts { env?: NodeJS.ProcessEnv; projectDir?: string; corpora?: Corpus[]; sgrep?: string | null; budgetMs?: number; sgrepTimeoutMs?: number; warmWaitMs?: number; /** also search the staged checkpoint corpora and let `session-resume-*` hits through, without the query saying "resume" (the mid-loop work-recall reference search; the per-prompt recall never sets it) */ includeCheckpoints?: boolean }

/**
 * A retired checkpoint is never injected: a memory whose header says HISTORY ONLY / SUPERSEDED, or another session's compaction file
 * (`resume-<8 hex>-…`), even when the prompt asks for a resume (a weight is not enough there); a `session-resume-*` file only when the prompt says "resume".
 */
function injectable(h: RecallHit, asksResume: boolean): boolean {
  if (h.label === 'skill' || h.label === 'knowledge' || h.label === 'history' || h.label === 'commits') return true;
  const b = path.basename(h.abs);
  if (/^resume-[0-9a-f]{8}-/.test(b) || isHistoryOnly(h.abs)) return false;
  if (b.startsWith('session-resume-')) return asksResume;
  return true;
}

/**
 * Rank the corpora against the query. sgrep gets `budgetMs` for the WHOLE call; if it has not answered (a cold or dirty index is rebuilding) the pure-TS
 * lexical ranker answers instead (stricter floor, mode 'lexical-fallback'), so a recall call never holds a prompt for the length of an index rebuild.
 * The sgrep children keep going (a killed cold build is finished detached by warmSgrep) but no further sgrep process is started once we gave up.
 */
export interface RecallResult { hits: RecallHit[]; mode: RecallMode; /** a session-start warm was still building an index when this prompt arrived */ warm?: boolean; /** ms this prompt waited for it (0 = none) */ waitedMs?: number }
export async function recallQueryDetailed(query: string, opts: RecallQueryOpts = {}): Promise<RecallResult> {
  try {
    const env = opts.env ?? process.env; const q = stripMachineText(query).replace(/\s+/g, ' ').trim().slice(0, 500);
    if (q.length < 8) return { hits: [], mode: 'sgrep' };
    const asksResume = /resume/i.test(q) || opts.includeCheckpoints === true;   // `includeCheckpoints` is an explicit switch; the word "resume" is never faked into a query
    const corpora = (opts.corpora ?? discoverCorpora(env, opts.projectDir)).filter((c) => asksResume || !c.checkpoint); if (!corpora.length) return { hits: [], mode: 'sgrep' };
    const bin = opts.sgrep === undefined ? sgrepBinary(env) : opts.sgrep;
    let wait = { warm: false, waitedMs: 0 };
    const lexical = (): RecallResult => ({ ...wait, hits: mergeHits([lexicalRank(q, corpora.filter((c) => !isRaw(c.label))).filter((h) => h.score >= LEXICAL_MIN_SCORE)]).filter((h) => injectable(h, asksResume)), mode: 'lexical-fallback' });
    if (!bin) return lexical();
    const cacheDir = path.join(env.CORTEX_HOME || env.HOME || os.homedir(), '.cache', 'sgrep-recall');
    try { fs.mkdirSync(cacheDir, { recursive: true }); } catch { /* best effort */ }
    wait = await waitForWarm(corpora, cacheDir, opts.warmWaitMs ?? WARM_WAIT_MS);   // first prompt(s) only: a warm is building the index, the 2.5 s budget would lose to it
    let abandoned = false; const parts: RecallHit[][] = new Array(corpora.length).fill(null).map(() => []); let next = 0;
    const done: boolean[] = new Array(corpora.length).fill(false);
    const worker = async (): Promise<void> => { for (let i = next++; i < corpora.length && !abandoned; i = next++) { parts[i] = await runSgrep(bin, q, corpora[i]!, cacheDir, opts.sgrepTimeoutMs); done[i] = true; } };
    const all = Promise.all(Array.from({ length: Math.min(SGREP_CONCURRENCY, corpora.length) }, worker)).then(() => true);
    let timer: NodeJS.Timeout | undefined;
    const budget = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), opts.budgetMs ?? SGREP_BUDGET_MS); });
    const answered = await Promise.race([all, budget]); if (timer) clearTimeout(timer);
    if (!answered) {
      abandoned = true;
      // Keep what sgrep already answered (field 12-08, a slow machine's first prompt: one cold corpus cost the whole call its semantic hits, and the
      // lexical ranker alone found nothing). The corpora still running are covered lexically, except session history (never ranked lexically).
      const answeredParts = parts.filter((_, i) => done[i]);
      if (!answeredParts.some((p) => p.length)) return lexical();
      const pending = corpora.filter((c, i) => !done[i] && !isRaw(c.label));
      const lex = pending.length ? lexicalRank(q, pending).filter((h) => h.score >= LEXICAL_MIN_SCORE) : [];
      return { ...wait, hits: mergeHits([...answeredParts, lex]).filter((h) => injectable(h, asksResume)), mode: 'sgrep-partial' };
    }
    return { ...wait, hits: mergeHits(parts).filter((h) => injectable(h, asksResume)), mode: 'sgrep' };
  } catch { return { hits: [], mode: 'sgrep' }; }
}

export async function recallQuery(query: string, opts: RecallQueryOpts = {}): Promise<RecallHit[]> { return (await recallQueryDetailed(query, opts)).hits; }

const norm = (t: string): string => t.replace(/\s+/g, ' ').trim();
/** The matched chunk as one line: a leading frontmatter block dropped (the description line already carries it), whitespace collapsed, and the
 *  description itself not repeated when the passage opens with it. */
function passageOf(text: string, desc: string): string {
  let t = text.replace(/^\s*---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/, '');
  t = norm(t.replace(/^\s*---\s*$/gm, ' '));
  if (desc) { const d = norm(desc).toLowerCase(); if (t.toLowerCase().startsWith(d)) t = t.slice(d.length).replace(/^[\s.:;,—–-]+/, ''); else if (d.startsWith(t.toLowerCase())) t = ''; }
  return t;
}
const cut = (t: string, max: number): string => (t.length <= max ? t : `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`);
/**
 * The part of a passage that answers the prompt: when the passage is longer than the excerpt budget, the run of consecutive sentences that carries
 * the most distinct prompt terms (ties: the earliest), instead of the first N characters (field 12-08: the key line sat past the window).
 */
export function focusPassage(passage: string, query: string | undefined, max: number): string {
  if (passage.length <= max || !query) return cut(passage, max);
  const terms = new Set(tokenizeIdentifier(query).filter((w) => w.length >= 3 && !STOP.has(w)).map(stemTerm));
  if (!terms.size) return cut(passage, max);
  const sentences = passage.split(/(?<=[.!?:;])\s+(?=\S)/).filter((x) => x.length);
  if (sentences.length < 2) return cut(passage, max);
  const hits = sentences.map((x) => new Set(tokenizeIdentifier(x).map(stemTerm).filter((w) => terms.has(w))));
  let best = { from: 0, to: 0, score: -1 };
  for (let i = 0; i < sentences.length; i++) {
    const seen = new Set<string>(); let len = 0;
    for (let j = i; j < sentences.length; j++) {
      len += sentences[j]!.length + (j > i ? 1 : 0);
      if (len > max - 2 && j > i) break;
      for (const w of hits[j]!) seen.add(w);
      if (seen.size > best.score) best = { from: i, to: j, score: seen.size };
    }
  }
  if (best.score <= 0 || best.from === 0) return cut(passage, max);
  return cut(`…${sentences.slice(best.from, best.to + 1).join(' ')}`, max);
}

const RECALL_INTRO = 'RECALL (automatic — local memory/skills/knowledge ranked against THIS prompt; each line carries an EXCERPT of the matching passage, not the whole file: open the file for the full text and verify against primaries before acting; "never"/"mine to run" lines are the operator\'s standing rules):';

/** `<date>-<harness>-<sid8>-seg0001.md` → `history 2026-12-08 some-harness` (the label of a history hit). */
export function historyLabel(file: string): string {
  const m = /^(\d{4}-\d\d-\d\d)-(.+)-[0-9a-f]{8}-seg\d+(?:p\d+)?\.md$/.exec(path.basename(file));
  return m ? `history ${m[1]} ${m[2]}` : 'history';
}
const historyHint = (query: string | undefined): string => {
  const terms = historyTerms(query ?? '', 3);
  return `(history lines are excerpts of earlier sessions: \`cortex canon find ${terms.length ? `"${terms.join(' ')}"` : '"<terms>"'}\` or the CanonPullSession tool returns the full exchange)`;
};

export function formatRecallContext(hits: RecallHit[], query?: string): string | null {
  if (!hits.length) return null;
  const hint = hits.some((h) => h.label === 'history') ? historyHint(query) : null;
  const cap = MAX_CHARS_PER_INJECTION - (hint ? hint.length + 1 : 0);   // the hint rides inside the same character budget
  const lines: string[] = []; let used = RECALL_INTRO.length;
  for (const h of hits) {
    const desc = isRaw(h.label) ? '' : description(h.abs);   // a history doc's description is its first prompt, a commit week doc's is a date range: neither summarises the passage
    const head = `- [${h.label === 'history' ? historyLabel(h.file) : h.label === 'commits' ? commitLabel(h.text) : (h.tag ?? h.label)}] ${h.file}:${h.start}-${h.end} (score ${h.score})`;
    const passage = passageOf(h.label === 'history' ? h.text.replace(/^\s*#[^\n]*\n/, '') : h.label === 'commits' ? commitPassage(h.text.replace(/^\s*---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '').replace(/^\s*# [^\n]*\n/, '')) : h.text, desc);
    // Without a description the passage IS the body (as before: it was the 300-char fallback).
    let line = desc ? `${head} — ${desc}` : head;
    const room = cap - used - 1 - line.length - 4;   // \n separators + the "\n  > " lead
    const budget = Math.min(PASSAGE_CHARS, room);
    if (passage && budget >= MIN_PASSAGE_CHARS) line += `\n  > ${focusPassage(passage, query, budget)}`;
    else if (!desc && passage) line = `${head} — ${cut(passage, Math.max(0, Math.min(300, cap - used - 1 - head.length - 3)))}`;
    if (used + 1 + line.length > MAX_CHARS_PER_INJECTION) { if (lines.length) break; line = cut(line, cap - used - 1); }
    lines.push(line); used += 1 + line.length;
  }
  if (hint && lines.some((l) => l.startsWith('- [history'))) lines.push(hint);
  return `${RECALL_INTRO}\n${lines.join('\n')}`;
}

/**
 * The `library` line (NEXUS_LIBRARIAN=auto): one cited pointer into the project's own document library — file › heading : lines plus a short quoted excerpt
 * (same excerpt limits as the other labels). No score: the librarian's fused scores are not comparable with recall's absolute ones. It rides OUTSIDE the
 * character budget of the memory lines (its own reserved slot), so it can never displace a memory hit.
 */
export function formatLibraryLine(h: LibrarySlotHit, query?: string): string {
  const where = h.root ? path.join(h.root, h.file) : h.file;
  const heading = norm(h.heading ?? '').slice(0, 120);
  const head = `- [library ${h.corpus}] ${where}${heading ? ` › ${heading}` : ''}:${h.start}-${h.end}`;
  const passage = passageOf(h.passage ?? '', '');
  return passage ? `${head}\n  > "${focusPassage(passage, query, PASSAGE_CHARS - 2)}"` : head;
}
/** The `library` part of the per-prompt recall engagement events (numbers, booleans and a reason word only — never a path, a file name or document text). */
export interface RecallLibraryDetail { asked: boolean; shown: boolean; ms: number; skipped?: string }

/** Rolling window (in prompts) over which CORTEX_RECALL_MAX applies. Operator 12-08: a LIFETIME cap of 6 made recall go silent for the rest
 *  of a long-lived session (field: six injections, then nothing for hours) — the cost bound must be a RATE, not a one-off allowance. */
export const RECALL_WINDOW_PROMPTS = 40;

/** Why the last choose() injected nothing (null when it injected). Banked as a `recall_skipped` event so "no injection" is never ambiguous. */
export type RecallSkipReason = 'cap' | 'no-hits' | 'below-floor' | 'cooldown';

const HISTORY_Q = new RegExp([
  String.raw`\b(?:did|have|had|were|was)\s+(?:we|you|i)\s+(?:already|ever|previously|before|decided?|discuss\w*|talk\w*|agree\w*|done|built|tried|added|fixed|shipped|set|made|written|said|told|asked|mention\w*|covered|handled|addressed|looked|seen|changed|used|run|ran)\b`,
  String.raw`\bhave\s+we\b`, String.raw`\bwhat\s+(?:did|have)\s+(?:we|you|i)\b`, String.raw`\bwhat\s+(?:was|were)\s+(?:decided|agreed|said|the\s+(?:decision|plan|reason|outcome))\b`,
  String.raw`\b(?:why|when|where|how|who)\s+(?:did|have|had|was|were)\s+(?:we|you|i|that|this|it|they)\b[^?.]{0,60}\b(?:decide\w*|choose|chose|pick\w*|add\w*|remove\w*|build|built|start\w*|stop\w*|work\w*|change\w*|make|made|use|used|set|fix\w*|break|broke|fail\w*|happen\w*|ship\w*|write|wrote|create\w*|delete\w*|disable\w*|enable\w*)\b`,
  String.raw`\bwho\s+decided\b`, String.raw`\bwho\s+(?:said|asked|wrote|built|added|changed|set)\b`, String.raw`\bwhen\s+did\s+we\b`, String.raw`\bwhy\s+did\s+we\b`, String.raw`\bhow\s+did\b[^?.]{0,50}\bwork\b`,
  String.raw`\balready\s+(?:been\s+)?(?:done|addressed|built|fixed|covered|handled|tried|decided|discussed|solved|implemented|looked|investigated|answered|written|exist\w*)\b`,
  String.raw`\b(?:previously|last\s+time|in\s+the\s+past|a\s+while\s+ago|earlier\s+(?:today|this\s+week|session)|yesterday|last\s+(?:week|night|session))\b`,
].join('|'), 'i');
/** The prompt reads as a question about EARLIER work or an earlier decision (same rule as the reference recall script). */
export function looksLikeHistory(q: string): boolean { return HISTORY_Q.test(q ?? ''); }
const HISTORY_FILLER = new Set('already ever previously before decided decide discussed earlier yesterday last time past while week night session work worked working about again remember recall'.split(' '));
/** Up to `n` search terms from a prompt: stop words and history filler out, longest first. */
export function historyTerms(q: string, n = 4): string[] {
  const ts = [...new Set(((q ?? '').toLowerCase().match(/[a-z][a-z0-9_.-]{3,}/g) ?? []).map((t) => t.replace(/[.-]+$/, '')))].filter((t) => t.length >= 4 && !STOP.has(t) && !HISTORY_FILLER.has(t));
  return ts.sort((a, b) => b.length - a.length || a.localeCompare(b)).slice(0, n);
}
/** `CORTEX_RECALL_HISTORY_POINTER` (default on while recall is on): a prior-work question gets a line telling the agent to search the session record. */
export const historyPointerEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|false|off|no)$/i.test(String(env.CORTEX_RECALL_HISTORY_POINTER ?? '').trim());
/** Memory only holds what somebody wrote down; the session record holds everything that was said. Operator 12-08: "what about things that you didnt write memories for?" */
export function historyPointer(q: string, canonTools = false): string | null {
  if (!looksLikeHistory(q)) return null;
  const terms = historyTerms(q); if (terms.length < 2) return null;
  const canon = canonTools ? ', then CanonListSessions / CanonPullSession for sessions of other agents and harnesses (find the tools with SearchTools if they are not loaded; if a tool is refused as not yet available, run one shell command first and ask again)' : '';
  return `HISTORY (automatic): this reads as a question about earlier work or an earlier decision, and it may never have been written to memory. Before answering or re-deriving it, search the session record: SearchConversationHistory with terms like ${terms.map((t) => `"${t}"`).join(', ')} (this and earlier sessions of this project)${canon}. If nothing turns up, say it is not recorded.`;
}
/** A history pointer is not repeated within this many prompts. */
export const HISTORY_POINTER_COOLDOWN = 5;

/**
 * The injection floor, as ONE pure function (the per-prompt session and the work-recall reference search both use it): a hit passes when its score
 * clears `minScore`, or when it is the curated top hit and ISOLATED (>= ISOLATED_MIN_SCORE and >= ISOLATED_MIN_GAP ahead of the next curated hit).
 * The isolated rule is about CURATED hits (memory / skills / knowledge): raw records (session history, commit messages) are scored on another scale, so they neither make a
 * curated #1 look crowded nor is admitted through the exception.
 */
export function passInjectionFloor(hits: RecallHit[], minScore: number): RecallHit[] {
  const curated = hits.filter((h) => !isRaw(h.label));
  const top = curated[0]; const second = curated[1]?.score ?? 0;
  const isolated = !!top && top.score >= ISOLATED_MIN_SCORE && top.score - second >= ISOLATED_MIN_GAP;
  return hits.filter((h) => h.score >= minScore || (h === top && isolated));
}

/** Per-session bookkeeping: at most `max` injections per RECALL_WINDOW_PROMPTS prompts, a file not repeated within COOLDOWN_PROMPTS prompts. */
export class RecallSession {
  private prompts = 0; private injectedAt: number[] = []; private seen = new Map<string, number>();
  lastSkip: RecallSkipReason | null = null;
  /** Read-only: the absolute paths of every file this session's per-prompt recall has injected so far (the work-recall lens skips them). */
  injectedPaths(): string[] { return [...this.seen.keys()]; }
  private lastPointerAt = -99; private pointerPrompts = 0;
  // The library slot (NEXUS_LIBRARIAN=auto): its own repeat suppression (a file is not shown again within COOLDOWN_PROMPTS prompts), kept apart from `seen`
  // so the work-recall lens's injectedPaths() is unchanged.
  private libSeen = new Map<string, number>();
  /** Read-only: would the NEXT prompt's injection be refused by the rolling cap? (the library slot is part of recall: it never goes past it) */
  atCap(): boolean { const next = this.prompts + 1; return this.injectedAt.filter((p) => next - p < RECALL_WINDOW_PROMPTS).length >= this.max; }
  /** The first library hit not shown within the cooldown (marked shown), or null. Call after choose() of the same prompt. */
  chooseLibrary(hits: LibrarySlotHit[]): LibrarySlotHit | null {
    for (const h of hits) {
      const key = `${h.corpus}\0${h.file}`;
      if (this.prompts - (this.libSeen.get(key) ?? -99) <= COOLDOWN_PROMPTS) continue;
      this.libSeen.set(key, this.prompts); return h;
    }
    return null;
  }
  /** A prompt whose block holds only the library line still counts as one injection against the cap. */
  noteInjection(): void { if (this.injectedAt[this.injectedAt.length - 1] !== this.prompts) this.injectedAt.push(this.prompts); }
  /** True at most once per HISTORY_POINTER_COOLDOWN prompts (call once per prompt). */
  pointerDue(): boolean { this.pointerPrompts++; if (this.pointerPrompts - this.lastPointerAt <= HISTORY_POINTER_COOLDOWN) return false; this.lastPointerAt = this.pointerPrompts; return true; }
  constructor(private readonly max: number = 6, private readonly minScore: number = DEFAULT_MIN_SCORE) {}
  choose(hits: RecallHit[]): RecallHit[] {
    this.prompts++; this.lastSkip = null;
    this.injectedAt = this.injectedAt.filter((p) => this.prompts - p < RECALL_WINDOW_PROMPTS);
    if (this.injectedAt.length >= this.max) { this.lastSkip = 'cap'; return []; }
    if (!hits.length) { this.lastSkip = 'no-hits'; return []; }
    // 12-05 proof finding: the absolute score FALLS with query length (a 150-char prompt with boilerplate scored the right memory 0.83 vs 0.98 for
    // its short form), so a fixed floor alone silently dropped a clear #1. An ISOLATED top hit (well above a lower floor AND far ahead of #2) is
    // admitted too; ties between several related memories still need the full floor.
    // The isolated-top rule is about CURATED hits (memory / skills / knowledge): raw session history is scored on another scale and must not make a
    // curated #1 look crowded, nor be admitted through it.
    const passing = passInjectionFloor(hits, this.minScore);
    // Raw records (session history OR commit messages) share RAW_MAX_SLOTS of the TOP_K slots, so the long tail cannot crowd out curated memory.
    const out: RecallHit[] = []; let hist = 0;
    for (const h of passing) {
      if (out.length >= TOP_K) break;
      if (this.prompts - (this.seen.get(h.abs) ?? -99) <= COOLDOWN_PROMPTS) continue;
      if (isRaw(h.label)) { if (hist >= RAW_MAX_SLOTS) continue; hist++; }
      out.push(h);
    }
    // Curated memory always reads first: a history excerpt is context for it, never the headline (field 12-08: a history hit at its 0.90 cap was
    // listed above the memory that states the rule).
    out.sort((x, y) => Number(isRaw(x.label)) - Number(isRaw(y.label)));
    if (out.length) { this.injectedAt.push(this.prompts); for (const h of out) this.seen.set(h.abs, this.prompts); }
    else this.lastSkip = passing.length ? 'cooldown' : 'below-floor';
    return out;
  }
}

/** The whole step the orchestrator calls: returns the context text to queue, or null. Dark ⇒ null without touching disk or spawning. */
/** The answering path of one prompt's search as banked on the per-prompt recall events: `warm` = the prompt waited on a session-start index warm. */
export type RecallModeLabel = 'sgrep' | 'lexical-fallback' | 'warm';
export function recallModeLabel(mode: RecallMode, waitedMs = 0): RecallModeLabel { return waitedMs > 0 ? 'warm' : mode === 'lexical-fallback' ? 'lexical-fallback' : 'sgrep'; }

export interface RecallSkipDetail { mode?: RecallMode; top?: number; topFile?: string; warm?: boolean; waitedMs?: number; /** wall time of this prompt's search, ms */ ms?: number; /** the library slot (NEXUS_LIBRARIAN=auto only; absent otherwise) */ library?: RecallLibraryDetail }

/** The `steering_injected {kind:'recall'}` detail: numbers and file names only. `source` keeps the raw search mode; `mode` is the three-valued label; `ms` is the search wall time. */
export function recallInjectedDetail(hits: RecallHit[], chars: number, mode: RecallMode, warm: { warm: boolean; waitedMs: number } | undefined, ms: number | undefined, library?: RecallLibraryDetail): Record<string, unknown> {
  const mix: Record<string, number> = {}; for (const h of hits) mix[h.label] = (mix[h.label] ?? 0) + 1;
  return { kind: 'recall', source: mode, mode: recallModeLabel(mode, warm?.waitedMs ?? 0), ms: ms ?? 0, warm: warm?.warm ?? false, waitedMs: warm?.waitedMs ?? 0, n: hits.length, chars, mix, files: hits.map((h) => path.basename(h.abs)).slice(0, 6), scores: hits.map((h) => h.score).slice(0, 6), ...(library ? { library } : {}) };
}
/** The `recall_skipped` detail: why nothing was injected, plus `ms` and `mode` wherever the search ran (`source` keeps the raw search mode). */
export function recallSkippedDetail(reason: string, detail: RecallSkipDetail): Record<string, unknown> {
  const { mode, ...rest } = detail;
  return mode ? { reason, ...rest, source: mode, mode: recallModeLabel(mode, detail.waitedMs ?? 0) } : { reason, ...rest };
}

export async function recallForPrompt(prompt: string, source: string | null | undefined, session: RecallSession, opts: { env?: NodeJS.ProcessEnv; projectDir?: string; onChosen?: (hits: RecallHit[], chars: number, mode: RecallMode, warm?: { warm: boolean; waitedMs: number }, ms?: number, library?: RecallLibraryDetail) => void; /** NEXUS_LIBRARIAN=auto only: ask the project library (a hard time box lives inside it); absent = the slot does not exist */ library?: (query: string) => Promise<LibrarySlotOutcome>; onSkipped?: (reason: RecallSkipReason | 'ineligible' | 'error', detail: RecallSkipDetail) => void; onPointer?: (chars: number, terms: number) => void; /** injectable git for the commit-docs build (tests) */ runGit?: RunGit; onCommitsBuild?: (r: CommitsBuildResult) => void } = {}): Promise<string | null> {
  const env = opts.env ?? process.env;
  if (!recallEnabled(env)) return null;
  const skipped = (reason: RecallSkipReason | 'ineligible' | 'error', detail: RecallSkipDetail = {}): null => { try { opts.onSkipped?.(reason, detail); } catch { /* observability never breaks recall */ } return null; };
  if (!shouldRecallPrompt(prompt, source)) return skipped('ineligible');
  try {
    maybeKickCommitsBuild({ env, projectDir: opts.projectDir, runGit: opts.runGit, onBuilt: opts.onCommitsBuild });   // background, <= once per 10 min; dark = no-op
    const q = stripMachineText(prompt);
    let pointer: string | null = null;
    if (historyPointerEnabled(env)) { const p = historyPointer(q, !!canonStoreDir(env)); if (p && session.pointerDue()) { pointer = p; try { opts.onPointer?.(p.length, historyTerms(q).length); } catch { /* observability never breaks recall */ } } }
    // The library slot starts NOW so it runs beside the sgrep search (its own hard time box); never past the rolling cap, never when the lever is absent.
    const libP = opts.library && !session.atCap() ? opts.library(q).catch((): LibrarySlotOutcome => ({ hits: [], ms: 0, asked: false, skipped: 'error' })) : null;
    const t0 = Date.now();
    const r = await recallQueryDetailed(q, { env, projectDir: opts.projectDir });
    const ms = Date.now() - t0;   // wall time of THIS prompt's search (incl. any wait on a session-start warm)
    const chosen = session.choose(r.hits);
    let libHit: LibrarySlotHit | null = null; let lib: RecallLibraryDetail | undefined;
    if (opts.library) {
      if (!libP) lib = { asked: false, shown: false, ms: 0, skipped: 'cap' };
      else {
        const lo = await libP; libHit = session.chooseLibrary(lo.hits);
        lib = { asked: lo.asked, shown: !!libHit, ms: lo.ms, ...(libHit ? {} : { skipped: lo.skipped ?? (lo.hits.length ? 'repeat' : 'no-hits') }) };
      }
    }
    let text = formatRecallContext(chosen, q);
    if (libHit) { const line = formatLibraryLine(libHit, q); text = text ? `${text}\n${line}` : `${RECALL_INTRO}\n${line}`; if (!chosen.length) session.noteInjection(); }
    if (text && opts.onChosen) { try { opts.onChosen(chosen, text.length, r.mode, { warm: !!r.warm, waitedMs: r.waitedMs ?? 0 }, ms, lib); } catch { /* observability never breaks recall */ } }   // engagement evidence (no content)
    if (!text) return skipped(session.lastSkip ?? 'no-hits', { mode: r.mode, top: r.hits[0]?.score, topFile: r.hits[0] ? path.basename(r.hits[0].abs) : undefined, warm: !!r.warm, waitedMs: r.waitedMs ?? 0, ms, ...(lib ? { library: lib } : {}) }) ?? pointer;
    return pointer ? `${text}\n${pointer}` : text;
  } catch { return skipped('error'); }
}
