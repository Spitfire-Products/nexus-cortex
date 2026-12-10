/**
 * Mid-loop WORK RECALL — the deterministic "prior-context reminder" (2026-12-09; spec docs/RECALL_STANDING_RULES_SPEC.md "Mid-loop work recall").
 *
 * The point (operator 2026-12-09): remind the agent, DURING a long task, to check prior context before it derives, diagnoses or rebuilds something
 * that already has history. NO model call anywhere in this path. After several tool calls on one task the lens PREPENDS, once, to the CURRENT tool
 * result a short `<system-reminder>` that says "check your memory index, its archive and your recent checkpoints", plus up to three memory-index
 * entries (quoted VERBATIM) that share rare terms with the task. Same tail-only, cache-safe channel as the standing-rule lens: never an earlier
 * message, the system prompt, the tools array or the thinking channel. Advisory only; everything fails open.
 *
 * It replaces the first design (a helper model wrote search queries, sgrep searched, the helper judged): in the field 3 of 4 injections were
 * misleading, the judge said "high" every time and each pass cost 10-15 s of helper calls.
 *
 * Dark by default (CORTEX_WORK_RECALL === 'true' AND CORTEX_RECALL === 'true'; in no profile bundle). With the lever off every function returns the
 * SAME object it was given, reads no file and starts nothing (bench/headless byte-identity).
 */
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { cortexProjectDir } from '../utils/stateDir.js';
import { isCheckpointName, isConflictFile, recallEnabled, stemTerm, tokenizeIdentifier } from './promptRecall.js';

export const WORK_RECALL_RING = 12;          // recent activity snippets kept
export const WORK_RECALL_LINES = 3;          // index entries quoted per reminder
const MAX_PROMPT_CHARS = 400;
const MAX_SNIPPET_CHARS = 220;
const MAX_REMINDER_CHARS = 900;              // the WHOLE prepended string, wrapper included
const ENTRY_CUT = 200;                       // a quoted entry is cut here (with an ellipsis)
const MIN_ENTRY_CHARS = 40;                  // below this per-line room, a line is dropped instead of cut to nothing
const MAX_REL_CHARS = 80;
const MAX_SHOWN = 500;
// Matching constants (deterministic; tune only with a labelled set). An entry matches when it shares >= MIN_SHARED_TERMS distinct task terms AND
// its idf-weighted coverage (summed idf of the shared terms / summed idf of the task's TOP_RARE_TERMS rarest terms that occur in any entry) clears
// COVERAGE_FLOOR. START VALUES — uncalibrated.
const MIN_TERM_CHARS = 4;
const MIN_SHARED_TERMS = 2;
const TOP_RARE_TERMS = 8;
const COVERAGE_FLOOR = 0.25;
// Index scan caps (a huge memory store must never make a tool call slow or heavy).
const MAX_MEMORY_FILES = 1500;
const MAX_INDEX_BYTES = 256 * 1024;
const FRONTMATTER_BYTES = 1200;
const MAX_CACHE_ENTRIES = 6000;

const REMINDER_HEAD = 'PRIOR CONTEXT CHECK (automatic, after several tool calls on one task): before you derive, diagnose or rebuild further, check whether this topic already has history — your memory index (MEMORY.md), its archive, and your recent checkpoints. Search them for the subject at hand; open a memory before relying on it.';
const REMINDER_INTRO = 'Index entries that share terms with this task:';

export const workRecallEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.CORTEX_WORK_RECALL === 'true' && recallEnabled(env);

const intEnv = (v: string | undefined, d: number, min: number): number => {
  const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n >= min ? Math.floor(n) : d;
};
const numEnv = (v: string | undefined, d: number, min = 0): number => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n >= min ? n : d; };
export const workRecallEvery = (env: NodeJS.ProcessEnv = process.env): number => intEnv(env.CORTEX_WORK_RECALL_EVERY, 6, 2);
export const workRecallMinIntervalS = (env: NodeJS.ProcessEnv = process.env): number => numEnv(env.CORTEX_WORK_RECALL_MIN_INTERVAL_S, 90, 0);
export const workRecallSessionMax = (env: NodeJS.ProcessEnv = process.env): number => intEnv(env.CORTEX_WORK_RECALL_SESSION_MAX, 12, 1);

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();
const cut = (t: string, max: number): string => (t.length <= max ? t : `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`);

/** The most informative short field of a tool call's input (null when the call carries nothing worth matching). */
export function activitySnippet(toolName: string, input: unknown): string | null {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const s = (k: string): string => (typeof i[k] === 'string' ? collapse(i[k] as string) : '');
  const detail = s('description') || (s('command') ? cut(s('command'), 200) : '') || s('file_path') || s('pattern') || s('query') || s('prompt');
  const name = typeof toolName === 'string' ? toolName : '';
  const out = detail ? `${name}: ${cut(detail, MAX_SNIPPET_CHARS)}` : name;
  return out ? out : null;
}

export class WorkRecallState {
  /** the last WORK_RECALL_RING activity snippets of the current task */
  ring: string[] = [];
  /** the current task's prompt (<= 400 chars) */
  prompt = '';
  /** tool calls since this task started */
  calls = 0;
  /** tool calls since the task started or since the last fire, whichever is later */
  sinceFire = 0;
  /** fires (emitting or not) in the current task: the first one always emits */
  taskFires = 0;
  /** wall clock of the last fire (session-wide) */
  lastFireAt: number | null = null;
  /** reminders actually injected this session */
  injections = 0;
  /** index entries already shown this session (session-wide, survives a new task) */
  shown = new Set<string>();

  record(snippet: string | null): void {
    if (!snippet) return;
    this.ring.push(snippet);
    if (this.ring.length > WORK_RECALL_RING) this.ring.splice(0, this.ring.length - WORK_RECALL_RING);
  }
  markShown(keys: string[]): void {
    for (const k of keys) this.shown.add(k);
    if (this.shown.size > MAX_SHOWN) this.shown = new Set([...this.shown].slice(-MAX_SHOWN / 2));
  }
}

const MACHINE_BLOCK = /<system-reminder>[\s\S]*?<\/system-reminder>|<task-notification>[\s\S]*?<\/task-notification>|<local-command-[a-z]+>[\s\S]*?<\/local-command-[a-z]+>|<command-[a-z]+>[\s\S]*?<\/command-[a-z]+>/g;

/**
 * A new, DIFFERENT user prompt starts a new task: the activity ring and the per-task counters belong to the old one (the shown-entry set and the
 * session counters do not). Same prompt text = no-op. A prompt that is only machine text (a background-task notice) is not a new task.
 */
export function setWorkRecallPrompt(state: WorkRecallState, prompt: string): void {
  const p = typeof prompt === 'string' ? collapse(prompt.replace(MACHINE_BLOCK, ' ')).slice(0, MAX_PROMPT_CHARS) : '';
  if (!p || p === state.prompt) return;
  state.prompt = p; state.ring = []; state.calls = 0; state.sinceFire = 0; state.taskFires = 0;
}

/** Record a tool call. Lever off ⇒ nothing is recorded. Never throws. */
export function noteToolCall(state: WorkRecallState, toolUse: { name: string; input: unknown }, deps: { env?: NodeJS.ProcessEnv } = {}): void {
  if (!workRecallEnabled(deps.env ?? process.env)) return;
  try {
    state.record(activitySnippet(toolUse?.name, toolUse?.input));
    state.calls++; state.sinceFire++;
  } catch { /* advisory */ }
}

/** The throttle: enough calls, enough time since the last fire, session cap not reached. Pure. */
export function workRecallDue(state: WorkRecallState, env: NodeJS.ProcessEnv, now: number): boolean {
  if (state.injections >= workRecallSessionMax(env)) return false;
  if (state.sinceFire < workRecallEvery(env)) return false;
  return state.lastFireAt === null || now - state.lastFireAt >= workRecallMinIntervalS(env) * 1000;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Terms
// ---------------------------------------------------------------------------------------------------------------------------------------------

/** Words that carry no topic: grammar, tool names and shell noise. */
const NOISE = new Set((
  'that this with from have will would could should there their what when where which while about into your were been being also then than them they here some more most only just like make made need needs does doing done '
  + 'still each other such very over under after before again once both same many much any all not but and the for are was has had its our out can may let get got use used using see seen '
  + 'bash shell read edit write grep glob file files path paths command commands task tasks tool tools echo true false null none undefined node npm npx run runs running cat head tail find sort list '
  + 'name names type text line lines code data item items value values result results output input error errors info warn debug sleep head type json yaml home user users'
).split(/\s+/).filter(Boolean));

/** Distinct stemmed task terms of a text: tokens (>= 4 chars, not numeric, not noise). */
export function taskTerms(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of tokenizeIdentifier(text)) {
    if (w.length < MIN_TERM_CHARS || NOISE.has(w) || /^\d+$/.test(w)) continue;
    const s = stemTerm(w);
    if (s.length >= 3 && !NOISE.has(s)) out.add(s);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Index entries (read at fire time, cached by path + mtime + size)
// ---------------------------------------------------------------------------------------------------------------------------------------------

/** The only filesystem surface of this module (tests inject a counting / throwing one). */
export interface WorkRecallIO {
  readdir(dir: string): string[];
  stat(p: string): { mtimeMs: number; size: number } | null;
  /** at most `maxBytes` from the start of the file, utf8 */
  read(p: string, maxBytes: number): string | null;
}
export const defaultWorkRecallIO: WorkRecallIO = {
  readdir: (dir) => fs.readdirSync(dir),
  stat: (p) => { try { const s = fs.statSync(p); return s.isFile() ? { mtimeMs: s.mtimeMs, size: s.size } : null; } catch { return null; } },
  read: (p, maxBytes) => {
    try {
      const fd = fs.openSync(p, 'r');
      try { const buf = Buffer.alloc(maxBytes); const n = fs.readSync(fd, buf, 0, maxBytes, 0); return buf.toString('utf8', 0, n); } finally { fs.closeSync(fd); }
    } catch { return null; }
  },
};

interface Entry {
  /** dedupe + shown key: the memory file the entry points to, else the line text */
  key: string;
  /** the entry as written: an index line without its `- ` bullet, or `name — description` from frontmatter */
  text: string;
  terms: ReadonlySet<string>;
  /** absolute memory file it points to (null when the line carries no link) */
  abs: string | null;
  /** path shown after the arrow */
  rel: string;
  /** file whose name is shown in the evidence event */
  base: string;
}
interface IndexLine { text: string; link: string | null; terms: Set<string> }
interface MemInfo { name: string; description: string; historyOnly: boolean; terms: Set<string>; mtimeMs: number }

const indexCache = new Map<string, { mtimeMs: number; size: number; lines: IndexLine[] }>();
const memCache = new Map<string, { mtimeMs: number; size: number; info: Omit<MemInfo, 'mtimeMs'> }>();
export const _resetWorkRecallCacheForTests = (): void => { indexCache.clear(); memCache.clear(); };

const LINK = /\]\(([^)\s]+?\.md)(?:#[^)]*)?\)/;

function parseIndex(text: string): IndexLine[] {
  const out: IndexLine[] = [];
  for (const raw of text.split('\n')) {
    const m = /^\s*-\s+(\S.*)$/.exec(raw);
    if (!m) continue;
    const line = m[1]!.trim();
    if (line.length < 8) continue;
    const lk = LINK.exec(line);
    const link = lk && !/^[a-z]+:\/\//i.test(lk[1]!) ? lk[1]! : null;
    const terms = taskTerms(line.replace(/\]\([^)]*\)/g, ']') + ' ' + (link ? path.basename(link, '.md') : ''));
    out.push({ text: line, link, terms });
  }
  return out;
}

function readIndexFile(file: string, io: WorkRecallIO): IndexLine[] {
  const st = io.stat(file); if (!st) return [];
  const hit = indexCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.lines;
  let text = io.read(file, MAX_INDEX_BYTES); if (text === null) return [];
  if (st.size > MAX_INDEX_BYTES) text = text.slice(0, Math.max(0, text.lastIndexOf('\n')));   // never a half line
  const lines = parseIndex(text);
  if (indexCache.size > MAX_CACHE_ENTRIES) indexCache.clear();
  indexCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, lines });
  return lines;
}

function parseFrontmatter(head: string, base: string): Omit<MemInfo, 'mtimeMs'> {
  let name = ''; let description = '';
  if (head.startsWith('---')) {
    const end = head.indexOf('\n---', 3);
    for (const l of head.slice(3, end > 0 ? end : head.length).split('\n')) {
      const m = /^(name|description):\s*(.*)$/.exec(l.trim());
      if (!m) continue;
      const v = collapse(m[2]!.replace(/^["']|["']$/g, ''));
      if (m[1] === 'name' && !name) name = v; else if (m[1] === 'description' && !description) description = v;
    }
  }
  const historyOnly = /HISTORY ONLY|SUPERSEDED/.test(head);
  const terms = taskTerms(`${name} ${description} ${base.replace(/\.md$/i, '')}`);
  return { name, description, historyOnly, terms };
}

function readMemory(file: string, st: { mtimeMs: number; size: number }, io: WorkRecallIO): MemInfo | null {
  const hit = memCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return { ...hit.info, mtimeMs: st.mtimeMs };
  const head = io.read(file, FRONTMATTER_BYTES); if (head === null) return null;
  const info = parseFrontmatter(head, path.basename(file));
  if (memCache.size > MAX_CACHE_ENTRIES) memCache.clear();
  memCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, info });
  return { ...info, mtimeMs: st.mtimeMs };
}

/** `<cortex home>/.cortex` (user level) and the project's `.cortex` (or its state dir); the same stores recall's memory corpora use. */
function memoryRoots(env: NodeJS.ProcessEnv, projectDir: string | undefined): Array<{ dir: string; user: boolean }> {
  const out: Array<{ dir: string; user: boolean }> = []; const seen = new Set<string>();
  const add = (dir: string, user: boolean): void => { const r = path.resolve(dir); if (!seen.has(r)) { seen.add(r); out.push({ dir: r, user }); } };
  add(path.join(env.CORTEX_HOME || env.HOME || os.homedir(), '.cortex'), true);
  if (projectDir) add(cortexProjectDir(projectDir, env), false);
  return out;
}

/** Every candidate "matching line": index lines first, then memories no index line points to (frontmatter name + description). */
export function collectEntries(env: NodeJS.ProcessEnv, projectDir: string | undefined, io: WorkRecallIO = defaultWorkRecallIO): Entry[] {
  const roots = memoryRoots(env, projectDir);
  const projectBase = projectDir ? path.resolve(projectDir) : null;
  const relOf = (root: { dir: string; user: boolean }, abs: string): string => {
    const base = root.user ? root.dir : (projectBase && abs.startsWith(projectBase + path.sep) ? projectBase : null);
    const rel = base ? path.relative(base, abs) : abs;
    return rel.length <= MAX_REL_CHARS ? rel : `…${rel.slice(rel.length - MAX_REL_CHARS + 1)}`;   // keep the tail: the file name is what matters
  };
  const mem = new Map<string, MemInfo>();
  let budget = MAX_MEMORY_FILES;
  const memDirs: Array<{ root: { dir: string; user: boolean }; names: Array<{ abs: string; st: { mtimeMs: number; size: number } }> }> = [];
  for (const root of roots) {
    const dir = path.join(root.dir, 'memory'); const names: Array<{ abs: string; st: { mtimeMs: number; size: number } }> = [];
    try {
      for (const n of io.readdir(dir)) {
        if (!n.endsWith('.md') || isConflictFile(n)) continue;
        const abs = path.join(dir, n); const st = io.stat(abs); if (st) names.push({ abs, st });
      }
    } catch { /* no memory dir */ }
    names.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs || (a.abs < b.abs ? -1 : 1));   // over the cap: the newest memories win
    const take = names.slice(0, Math.max(0, budget)); budget -= take.length;
    for (const f of take) { try { const info = readMemory(f.abs, f.st, io); if (info) mem.set(f.abs, info); } catch { /* skip one file */ } }
    memDirs.push({ root, names: take });
  }

  const entries: Entry[] = []; const seen = new Set<string>();
  for (const root of roots) {
    for (const idx of ['MEMORY.md', 'ARCHIVE_INDEX.md']) {
      const file = path.join(root.dir, idx);
      let lines: IndexLine[] = [];
      try { lines = readIndexFile(file, io); } catch { /* unreadable index */ }
      for (const l of lines) {
        const abs = l.link ? path.resolve(root.dir, l.link) : null;
        const key = abs ?? `line:${l.text.slice(0, 120)}`;
        if (seen.has(key)) continue; seen.add(key);
        const info = abs ? mem.get(abs) : undefined;
        const terms = info ? new Set([...l.terms, ...info.terms]) : l.terms;
        entries.push({ key, text: l.text, terms, abs, rel: abs ? relOf(root, abs) : idx, base: abs ? path.basename(abs) : idx });
      }
    }
  }
  for (const d of memDirs) {
    for (const f of d.names) {
      if (seen.has(f.abs)) continue;
      const info = mem.get(f.abs); if (!info) continue;
      seen.add(f.abs);
      const label = info.name || path.basename(f.abs, '.md');
      entries.push({ key: f.abs, text: info.description ? `${label} — ${info.description}` : label, terms: info.terms, abs: f.abs, rel: relOf(d.root, f.abs), base: path.basename(f.abs) });
    }
  }

  // Retired checkpoints go; the NEWEST checkpoint may stay.
  let newest: string | null = null; let newestAt = -1;
  for (const [abs, info] of mem) if (isCheckpointName(path.basename(abs)) && !info.historyOnly && info.mtimeMs > newestAt) { newest = abs; newestAt = info.mtimeMs; }
  return entries.filter((e) => {
    if (!e.abs) return true;
    if (mem.get(e.abs)?.historyOnly) return false;
    return !isCheckpointName(path.basename(e.abs)) || e.abs === newest;
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------------------------------------------------------------------------

/** Entries sharing >= 2 task terms whose idf-weighted coverage clears the floor, best first; entries in `shown` are skipped. */
export function matchEntries(entries: Entry[], task: Set<string>, shown: ReadonlySet<string>): Entry[] {
  if (!entries.length || !task.size) return [];
  const df = new Map<string, number>();
  for (const e of entries) for (const t of e.terms) if (task.has(t)) df.set(t, (df.get(t) ?? 0) + 1);
  if (!df.size) return [];
  const idf = new Map<string, number>(); for (const [t, n] of df) idf.set(t, Math.log(1 + entries.length / n));
  const top = [...idf.values()].sort((a, b) => b - a).slice(0, TOP_RARE_TERMS);
  const denom = top.reduce((s, v) => s + v, 0); if (denom <= 0) return [];
  const scored: Array<{ e: Entry; score: number; at: number }> = [];
  entries.forEach((e, at) => {
    if (shown.has(e.key)) return;
    let n = 0; let sum = 0;
    for (const t of e.terms) { const w = idf.get(t); if (w !== undefined) { n++; sum += w; } }
    if (n >= MIN_SHARED_TERMS && sum / denom >= COVERAGE_FLOOR) scored.push({ e, score: sum / denom, at });
  });
  return scored.sort((a, b) => b.score - a.score || a.at - b.at).map((s) => s.e);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Reminder
// ---------------------------------------------------------------------------------------------------------------------------------------------

export interface ReminderLine { text: string; rel: string }

/** The reminder prepended to a tool result; the WHOLE string (wrapper included) is <= 900 chars. Entries are quoted verbatim, cut with an ellipsis. */
export function formatWorkRecallReminder(lines: ReminderLine[]): { text: string; shown: number } {
  const open = `<system-reminder>${REMINDER_HEAD}`; const close = '</system-reminder>\n\n';
  for (let n = Math.min(lines.length, WORK_RECALL_LINES); n >= 1; n--) {
    const fixed = open.length + 1 + REMINDER_INTRO.length + close.length;
    const perLine = Math.floor((MAX_REMINDER_CHARS - fixed) / n) - 1;       // -1: the joining newline
    const use = lines.slice(0, n); let ok = true;
    const out = use.map((l) => {
      const suffix = ` → ${l.rel}`;
      const room = Math.min(ENTRY_CUT, perLine - 2 - suffix.length);        // 2 = "- "
      if (room < MIN_ENTRY_CHARS) { ok = false; return ''; }
      return `- ${cut(collapse(l.text), room)}${suffix}`;
    });
    if (ok) return { text: `${open}\n${REMINDER_INTRO}\n${out.join('\n')}${close}`, shown: n };
  }
  return { text: `${open}${close}`, shown: 0 };
}

export const reminderHash = (reminder: string): string => createHash('sha256').update(reminder).digest('hex').slice(0, 16);

/** Evidence of an injected reminder: numbers, file basenames and a hash only — never entry text. */
export interface WorkRecallReminderEvent { calls: number; entriesScanned: number; matched: number; shown: string[]; chars: number; sha256: string; ms: number }
/** Evidence of a fire that emitted nothing ("0 reminders" must be distinguishable from "never ran"): numbers only. */
export interface WorkRecallPassReport { outcome: 'no-new-entries'; calls: number; entriesScanned: number; matched: number; ms: number }

export interface ApplyWorkRecallArgs<R extends { content: string; metadata?: any }> {
  env?: NodeJS.ProcessEnv;
  result: R;
  state: WorkRecallState;
  projectDir?: string;
  now?: () => number;
  io?: WorkRecallIO;
  onFire?: (e: WorkRecallReminderEvent) => void;
  onPass?: (r: WorkRecallPassReport) => void;
}

/**
 * The lens: returns `result` itself unless the lever is on AND the throttle is due AND the result is a plain (non-blocking) string AND there is
 * something to say (the first fire of a task always emits; later ones only when an index entry not shown before this session matches).
 * Call `noteToolCall` for the same tool call first.
 */
export function applyWorkRecall<R extends { content: string; metadata?: any }>(a: ApplyWorkRecallArgs<R>): R {
  const env = a.env ?? process.env;
  if (!workRecallEnabled(env)) return a.result;
  try {
    if (a.result.metadata?.loopToolBlock || typeof a.result.content !== 'string') return a.result;   // the fire is NOT consumed: the next plain result gets it
    const now = (a.now ?? Date.now)();
    if (!workRecallDue(a.state, env, now)) return a.result;
    const t0 = Date.now(); const st = a.state;
    const first = st.taskFires === 0;
    st.sinceFire = 0; st.lastFireAt = now; st.taskFires++;
    const entries = collectEntries(env, a.projectDir, a.io ?? defaultWorkRecallIO);
    const matches = matchEntries(entries, taskTerms(`${st.prompt} ${st.ring.join(' ')}`), st.shown);
    if (!first && !matches.length) {
      try { a.onPass?.({ outcome: 'no-new-entries', calls: st.calls, entriesScanned: entries.length, matched: 0, ms: Date.now() - t0 }); } catch { /* observability only */ }
      return a.result;
    }
    const r = formatWorkRecallReminder(matches.slice(0, WORK_RECALL_LINES).map((e) => ({ text: e.text, rel: e.rel })));
    const listed = matches.slice(0, r.shown);
    st.markShown(listed.map((e) => e.key)); st.injections++;
    try {
      a.onFire?.({ calls: st.calls, entriesScanned: entries.length, matched: matches.length, shown: listed.map((e) => e.base), chars: r.text.length, sha256: reminderHash(r.text), ms: Date.now() - t0 });
    } catch { /* observability only */ }
    return { ...a.result, content: r.text + a.result.content };
  } catch { return a.result; }
}
