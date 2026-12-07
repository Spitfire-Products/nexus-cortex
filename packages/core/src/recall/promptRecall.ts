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
 * Scoring mirrors agent-home scripts/recall/recall.py: (semantic + 0.02·min(bm25,40)) × weight — ABSOLUTE (sgrep's `fused` is relative to
 * each corpus's own top hit, so every corpus's #1 would look equal).
 */
import { createHash } from 'crypto';
import { execFile, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

export interface RecallHit { label: 'memory' | 'peer-memory' | 'skill' | 'knowledge'; file: string; abs: string; start: number; end: number; score: number; text: string; name?: string }
export interface Corpus { label: RecallHit['label']; dir: string; weight: number }

export const recallEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.CORTEX_RECALL === 'true';
const num = (v: string | undefined, d: number, min = 0): number => { const n = Number(v); return Number.isFinite(n) && n >= min ? n : d; };
export const recallMinScore = (env: NodeJS.ProcessEnv = process.env): number => num(env.CORTEX_RECALL_MIN_SCORE, 0.85);
export const recallMaxInjections = (env: NodeJS.ProcessEnv = process.env): number => Math.floor(num(env.CORTEX_RECALL_MAX, 6, 1));
const MAX_CHARS_PER_INJECTION = 1400;
const TOP_K = 3;
const COOLDOWN_PROMPTS = 10;
/** An isolated #1 hit is injected below the full floor when it is at least this good AND this far ahead of the runner-up (see RecallSession.choose). */
export const ISOLATED_MIN_SCORE = 0.65;
export const ISOLATED_MIN_GAP = 0.4;

/** Prompts that never get recall: too short, or the repeating poll/cron prompts of scheduled agents. */
export function shouldRecallPrompt(prompt: string, source: string | null | undefined): boolean {
  const p = (prompt ?? '').trim();
  if (p.length < 20) return false;
  if (source === 'schedule') return false;
  if (/^\[(idle cache-warm|session-monitor|desktop-feedback loop|mail poll|self-check|wake-check|resume-check)/i.test(p)) return false;
  return true;
}

/** A memory whose own header says HISTORY ONLY / SUPERSEDED is a retired checkpoint: it must never outrank its successor (m2-cortex 12-06). */
export function isHistoryOnly(file: string): boolean {
  try { const fd = fs.openSync(file, 'r'); try { const buf = Buffer.alloc(1500); const n = fs.readSync(fd, buf, 0, 1500, 0); return /HISTORY ONLY|SUPERSEDED/.test(buf.toString('utf8', 0, n)); } finally { fs.closeSync(fd); } } catch { return false; }
}

export function recallWeight(label: Corpus['label'], file: string): number {
  const b = path.basename(file);
  if (label === 'skill' || label === 'knowledge') return 1;
  if (isHistoryOnly(file)) return 0.45;
  if (/^resume-[0-9a-f]{8}-/.test(b)) return 0.45;                // another session's compaction checkpoint (m2-cortex 12-07: ranked #1 for the wrong session)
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
export function stageSkills(home: string): string | null {
  const stage = path.join(home, '.cache', 'sgrep-recall', 'skills-md');
  const found = new Map<string, string>(); const names = new Set<string>(); const hashes = new Set<string>();
  for (const root of [path.join(home, '.claude', 'skills'), path.join(home, '.cortex', 'skills'), path.join(home, 'agent-home', 'skills')]) {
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

/** This machine's corpora, OWN harness store first: ~/.cortex/memory + <project>/.cortex/memory (1.0); the Claude Code peer's stores lower. */
export function discoverCorpora(env: NodeJS.ProcessEnv = process.env, projectDir?: string): Corpus[] {
  const home = env.CORTEX_HOME || env.HOME || os.homedir();
  const out: Corpus[] = []; const seen = new Set<string>();
  const add = (label: Corpus['label'], dir: string, weight: number) => {
    try {
      if (!fs.statSync(dir).isDirectory()) return;
      const real = fs.realpathSync(dir); if (seen.has(real)) return; seen.add(real);
      out.push({ label, dir, weight });
    } catch { /* absent */ }
  };
  add('memory', path.join(home, '.cortex', 'memory'), 1);
  if (projectDir) add('memory', path.join(projectDir, '.cortex', 'memory'), 1);
  try {
    const root = path.join(home, '.claude', 'projects');
    for (const d of fs.readdirSync(root).sort()) add('peer-memory', path.join(root, d, 'memory'), 0.6);
  } catch { /* none */ }
  const staged = stageSkills(home); if (staged) add('skill', staged, 0.8);
  add('knowledge', path.join(home, 'agent-home', 'knowledge'), 0.72);
  return out;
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
  const out: RecallHit[] = [];
  for (const r of rows) {
    if (!r || typeof r.path !== 'string' || r.path.includes('.agent-home-conflict')) continue;
    if (corpus.label === 'skill' && path.basename(r.path) !== 'SKILL.md') continue; // real skill parents also hold scripts/changelogs/personas: noise
    let abs = path.isAbsolute(r.path) ? r.path : path.join(corpus.dir, r.path);
    if (corpus.label === 'skill') { try { abs = fs.readFileSync(path.join(path.dirname(abs), '.src'), 'utf8').trim() || abs; } catch { /* unstaged */ } }
    const sc = r.scores ?? {};
    out.push({
      label: corpus.label, file: abs, abs, start: Number(r.start) || 0, end: Number(r.end) || 0, text: String(r.content ?? ''),
      score: round4(absoluteScore(Number(sc.semantic) || 0, Number(sc.bm25) || 0) * corpus.weight * recallWeight(corpus.label, abs)),
    });
  }
  return out;
}
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** Single-flight lock for the detached index build: true = this caller owns the build. A lock older than 150 s is stale (the builder is hard-capped at 120 s). */
export function tryWarmLock(cacheDir: string, key: string, now = Date.now()): { ok: boolean; release: () => void } {
  const lock = path.join(cacheDir, `warm-${createHash('md5').update(key).digest('hex').slice(0, 10)}.lock`);
  const release = (): void => { try { fs.rmSync(lock, { force: true }); } catch { /* gone */ } };
  try {
    try { if (now - fs.statSync(lock).mtimeMs > 150_000) fs.rmSync(lock, { force: true }); } catch { /* none */ }
    fs.closeSync(fs.openSync(lock, 'wx'));
    return { ok: true, release };
  } catch { return { ok: false, release }; }
}

/** A cold index build (a big memory folder: ~11 s) outlives the 6 s query cap and a killed build never publishes, so it would never finish. On a timeout, finish it detached (one builder per corpus, hard-capped at 120 s) so the NEXT prompt is warm. */
function warmSgrep(bin: string, corpus: Corpus, cacheDir: string): void {
  try {
    const lock = tryWarmLock(cacheDir, corpus.dir); if (!lock.ok) return;
    const child = spawn(bin, ['--json', '-n', '1', '--cache-dir', cacheDir, 'warm', corpus.dir], { detached: true, stdio: 'ignore' });
    const cap = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* done */ } }, 120_000); cap.unref();
    child.on('exit', () => { clearTimeout(cap); lock.release(); }); child.on('error', () => { clearTimeout(cap); lock.release(); });
    child.unref();
  } catch { /* best effort */ }
}

function runSgrep(bin: string, query: string, corpus: Corpus, cacheDir: string): Promise<RecallHit[]> {
  return new Promise((resolve) => {
    try {
      execFile(bin, ['--json', '--explain', '--cache-dir', cacheDir, '-n', corpus.label === 'skill' ? '24' : '6', query, corpus.dir], { timeout: 6000, maxBuffer: 8 * 1024 * 1024 },
        (err, stdout) => {
          if (!err) return resolve(parseSgrep(String(stdout), corpus));
          if ((err as NodeJS.ErrnoException & { killed?: boolean }).killed) { warmSgrep(bin, corpus, cacheDir); return resolve(lexicalHits(query, corpus)); } // cold index: answer lexically now, finish the build behind
          resolve([]);
        });
    } catch { resolve([]); }
  });
}

/** No sgrep: term-count scan over .md files; needs ≥ 3 distinct query terms. Cheap for the few-hundred-file stores this serves. */
export function lexicalHits(query: string, corpus: Corpus, maxFiles = 4000): RecallHit[] {
  const terms = [...new Set((query.toLowerCase().match(/[a-z0-9_.-]{4,}/g) ?? []))];
  if (terms.length < 3) return [];
  const out: RecallHit[] = []; let seen = 0;
  const walk = (dir: string): void => {
    let ents: fs.Dirent[]; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (seen > maxFiles) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.name.endsWith('.md')) continue;
      seen++;
      let t: string; try { t = fs.readFileSync(p, 'utf8').slice(0, 300_000).toLowerCase(); } catch { continue; }
      const hit = terms.filter((x) => t.includes(x));
      if (hit.length >= 3) {
        const i = t.indexOf(hit[0]!); const ln = t.slice(0, i).split('\n').length;
        out.push({ label: corpus.label, file: p, abs: p, start: ln, end: ln + 8, text: t.slice(Math.max(0, i - 80), i + 220),
          score: round4(Math.min(1.1, 0.8 + 0.02 * hit.length) * corpus.weight * recallWeight(corpus.label, p)) });
      }
    }
  };
  walk(corpus.dir);
  return out.sort((a, b) => b.score - a.score).slice(0, 6);
}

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

export async function recallQuery(query: string, opts: { env?: NodeJS.ProcessEnv; projectDir?: string; corpora?: Corpus[]; sgrep?: string | null } = {}): Promise<RecallHit[]> {
  try {
    const env = opts.env ?? process.env; const q = (query ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (q.length < 8) return [];
    const corpora = opts.corpora ?? discoverCorpora(env, opts.projectDir); if (!corpora.length) return [];
    const bin = opts.sgrep === undefined ? sgrepBinary(env) : opts.sgrep;
    const cacheDir = path.join(env.CORTEX_HOME || env.HOME || os.homedir(), '.cache', 'sgrep-recall');
    try { fs.mkdirSync(cacheDir, { recursive: true }); } catch { /* best effort */ }
    const parts = await Promise.all(corpora.map((c) => (bin ? runSgrep(bin, q, c, cacheDir) : Promise.resolve(lexicalHits(q, c)))));
    return mergeHits(parts);
  } catch { return []; }
}

export function formatRecallContext(hits: RecallHit[]): string | null {
  if (!hits.length) return null;
  const lines: string[] = []; let used = 0;
  for (const h of hits) {
    const body = description(h.abs) || h.text.replace(/\s+/g, ' ').trim().slice(0, 300);
    const line = `- [${h.label}] ${h.file}:${h.start}-${h.end} (score ${h.score}) — ${body}`;
    if (used + line.length > MAX_CHARS_PER_INJECTION && lines.length) break;
    lines.push(line.slice(0, MAX_CHARS_PER_INJECTION)); used += line.length;
  }
  return `RECALL (automatic — local memory/skills/knowledge ranked against THIS prompt; read the file before acting on it and verify against primaries; "never"/"mine to run" lines are the operator's standing rules):\n${lines.join('\n')}`;
}

/** Per-session bookkeeping: total injections capped, a file not repeated within COOLDOWN_PROMPTS prompts. */
export class RecallSession {
  private prompts = 0; private injections = 0; private seen = new Map<string, number>();
  constructor(private readonly max: number = 6, private readonly minScore: number = 0.85) {}
  choose(hits: RecallHit[]): RecallHit[] {
    this.prompts++;
    if (this.injections >= this.max) return [];
    // 12-05 proof finding: the absolute score FALLS with query length (a 150-char prompt with boilerplate scored the right memory 0.83 vs 0.98 for
    // its short form), so a fixed floor alone silently dropped a clear #1. An ISOLATED top hit (well above a lower floor AND far ahead of #2) is
    // admitted too; ties between several related memories still need the full floor.
    const top = hits[0]; const second = hits[1]?.score ?? 0;
    const isolated = !!top && top.score >= ISOLATED_MIN_SCORE && top.score - second >= ISOLATED_MIN_GAP;
    const out = hits.filter((h, i) => (h.score >= this.minScore || (i === 0 && isolated)) && this.prompts - (this.seen.get(h.abs) ?? -99) > COOLDOWN_PROMPTS).slice(0, TOP_K);
    if (out.length) { this.injections++; for (const h of out) this.seen.set(h.abs, this.prompts); }
    return out;
  }
}

/** The whole step the orchestrator calls: returns the context text to queue, or null. Dark ⇒ null without touching disk or spawning. */
export async function recallForPrompt(prompt: string, source: string | null | undefined, session: RecallSession, opts: { env?: NodeJS.ProcessEnv; projectDir?: string; onChosen?: (hits: RecallHit[], chars: number) => void } = {}): Promise<string | null> {
  const env = opts.env ?? process.env;
  if (!recallEnabled(env) || !shouldRecallPrompt(prompt, source)) return null;
  try {
    const chosen = session.choose(await recallQuery(prompt, { env, projectDir: opts.projectDir }));
    const text = formatRecallContext(chosen);
    if (text && opts.onChosen) { try { opts.onChosen(chosen, text.length); } catch { /* observability never breaks recall */ } }   // engagement evidence (no content)
    return text;
  } catch { return null; }
}
