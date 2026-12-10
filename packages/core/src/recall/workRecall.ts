/**
 * Mid-loop WORK RECALL — the deterministic "prior-context reminder" (2026-12-09; spec docs/RECALL_STANDING_RULES_SPEC.md "Mid-loop work recall").
 *
 * The point (operator 2026-12-09): remind the agent, DURING a long task, to check prior context before it derives, diagnoses or rebuilds something
 * that already has history. NO model call anywhere in this path. After several tool calls on one task the lens PREPENDS, once, to the CURRENT tool
 * result a short `<system-reminder>` that says "your memory index is already in front of you; check what is NOT: the archive, memories outside the
 * index, past sessions", plus up to three of exactly those candidates (quoted verbatim, link target stripped) that share rare terms with the task.
 * Candidates are what the agent does NOT already have in context (2026-12-09 field trial: every relevant hot-index entry was already loaded): the
 * archive index lines (MEMORY.archive.md, ARCHIVE_INDEX.md) and memory files no hot-index line links, minus anything the per-prompt recall already
 * injected this session. The hot index itself (MEMORY.md) is read only to learn which files it already links. Same tail-only, cache-safe channel as the standing-rule lens: never an earlier
 * message, the system prompt, the tools array or the thinking channel. Advisory only; everything fails open.
 *
 * SECOND PART (4.141.28, `CORTEX_WORK_RECALL_SEARCH`, default on while the lever is on): the operator's original idea for mid-loop recall — an sgrep
 * REFERENCE search keyed on the agent's OWN last statement (the visible text of the step that issued the tool call; else the task prompt + the last
 * tool-call snippets). At a due fire the per-prompt recall engine (`recallQueryDetailed`, same corpora / budget / lexical fallback / floor) is started in
 * the background (fire-and-forget, single-flight, never awaited by the tool result that started it); up to 2 passages that clear the per-prompt
 * injection floor and are not already in front of the agent are quoted VERBATIM on a LATER tool result. NO model, NO judge.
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
import {
  historyLabel, isCheckpointName, isConflictFile, isHistoryOnly, passInjectionFloor, recallEnabled, recallMinScore, recallModeLabel, recallQueryDetailed, stemTerm,
  tokenizeIdentifier, type RecallHit, type RecallModeLabel, type RecallResult,
} from './promptRecall.js';

export const WORK_RECALL_RING = 12;          // recent activity snippets kept
export const WORK_RECALL_LINES = 3;          // index entries quoted per reminder
const MAX_PROMPT_CHARS = 400;
const MAX_SNIPPET_CHARS = 220;
const MAX_REMINDER_CHARS = 900;              // the WHOLE prepended string, wrapper included
const ENTRY_CUT = 200;                       // a quoted entry is cut here (with an ellipsis)
const MIN_ENTRY_CHARS = 40;                  // a SINGLE entry needs at least this much room, else the head goes alone
const MIN_ROOM_MULTI = 120;                  // with 2-3 entries each needs this much room for entry text (else fewer entries are shown): a quoted entry must carry its meaning
const MAX_REL_CHARS = 80;
const MAX_SHOWN = 500;
// Matching constants (deterministic; tune only with a labelled set). An entry matches when it shares >= MIN_SHARED_TERMS distinct task terms AND
// its idf-weighted coverage (summed idf of the shared terms / summed idf of the task's TOP_RARE_TERMS rarest terms that occur in any entry) clears
// COVERAGE_FLOOR. START VALUES — uncalibrated.
const MIN_TERM_CHARS = 4;
const MIN_SHARED_TERMS = 2;
const TOP_RARE_TERMS = 8;
const COVERAGE_FLOOR = 0.25;
// Document-frequency cap: a task term counts (toward the shared-term rule AND the score) only when it occurs in at most max(DF_CAP_MIN,
// ceil(DF_CAP_FRAC * N)) of the N candidates, so a common word cannot carry a match. UNCALIBRATED start values; field 2026-12-09: noise entries matched
// on one common word ("recall", "check", "restart") plus one other.
const DF_CAP_FRAC = 0.2;
const DF_CAP_MIN = 2;
// Index scan caps (a huge memory store must never make a tool call slow or heavy).
const MAX_MEMORY_FILES = 1500;
const MAX_INDEX_BYTES = 256 * 1024;
const FRONTMATTER_BYTES = 1200;
const MAX_CACHE_ENTRIES = 6000;
// Reference search (second part). START VALUES — uncalibrated.
export const WORK_RECALL_REFS = 2;           // passages quoted per delivery
const STATEMENT_MAX = 600;                   // the agent's last statement kept in the state (the LAST 600 chars)
const MIN_STATEMENT_CHARS = 40;              // a statement is the query only when it has at least this many chars ...
const MIN_STATEMENT_TERMS = 4;               // ... and at least this many task terms
const QUERY_MAX = 500;                       // the engine cuts a query here anyway
const FALLBACK_PROMPT_CHARS = 200;
const FALLBACK_RING = 6;
const MAX_REFS_CHARS = 900;                  // a reference reminder on its own, wrapper included
const MAX_COMBINED_CHARS = 1400;             // an index reminder + references in ONE block, wrapper included
const PENDING_TTL_MS = 10 * 60 * 1000;       // a search result older than this is dropped, undelivered
const SEARCH_STALE_MS = 5 * 60 * 1000;      // an in-flight search older than this no longer blocks a new one (a hung promise must not disable the part for the session; the engine's own budgets are ~12 s)
const MIN_REF_PASSAGE = 60;                  // a passage with less room than this is not shown (the hit is dropped, fewer hits share the room)

const REMINDER_HEAD = 'PRIOR CONTEXT CHECK (automatic, after several tool calls on one task): your memory index is already in front of you — before you derive, diagnose or rebuild further, check what is NOT: the memory archive, memories outside the index, and past sessions. Search them for the subject at hand; open a memory before relying on it.';
const REMINDER_INTRO = 'Archived or unindexed memories that share terms with this task:';
/** Archive index files next to each injected MEMORY.md: the harness's own spill file, then a hand-kept ARCHIVE_INDEX.md. */
const ARCHIVE_FILES = ['MEMORY.archive.md', 'ARCHIVE_INDEX.md'];

export const workRecallEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.CORTEX_WORK_RECALL === 'true' && recallEnabled(env);
/** The reference-search part: on with the lever unless `CORTEX_WORK_RECALL_SEARCH=false`. */
export const workRecallSearchEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => workRecallEnabled(env) && !/^(false|0|off|no)$/i.test(String(env.CORTEX_WORK_RECALL_SEARCH ?? '').trim());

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
  /** the agent's most recent non-empty visible statement of the current task (<= 600 chars, the LAST 600 when longer) */
  statement = '';
  /** bumped by every NEW task (`setWorkRecallPrompt`): a search that started under an older generation is superseded */
  generation = 0;
  /** reference search: start time (ms) of the one in-flight search, else null; `searchToken` identifies it */
  searchStartedAt: number | null = null;
  searchToken = 0;
  /** a finished search waiting for the next eligible tool result */
  pendingRefs: PendingRefs | null = null;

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
  state.statement = ''; state.pendingRefs = null; state.generation++;   // a statement / search result belongs to the old task
}

/**
 * The VISIBLE text of the assistant step that issued the current tool call (text blocks only — thinking / reasoning blocks are never read), machine
 * wrappers stripped, whitespace collapsed. null = nothing to record: lever or search part off, a sub-agent, or no usable content. The orchestrator
 * stores the result only when it is non-null, so a dark session stores nothing.
 */
export function workRecallStepText(content: unknown, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!workRecallSearchEnabled(env)) return null;
  if (parseInt(env.CORTEX_AGENT_DEPTH ?? '', 10) > 0) return null;
  try {
    if (!Array.isArray(content)) return null;
    const parts: string[] = [];
    for (const b of content) if (b && typeof b === 'object' && (b as any).type === 'text' && typeof (b as any).text === 'string') parts.push((b as any).text);
    return collapse(parts.join(' ').replace(MACHINE_BLOCK, ' '));
  } catch { return null; }
}

/** Keep the most recent NON-EMPTY statement (the last 600 chars of it). Empty / non-string input changes nothing. */
export function setWorkRecallStatement(state: WorkRecallState, text: unknown): void {
  if (typeof text !== 'string') return;
  const t = collapse(text.replace(MACHINE_BLOCK, ' '));
  if (t) state.statement = t.length > STATEMENT_MAX ? t.slice(-STATEMENT_MAX) : t;
}

/** The search query and where it came from: the statement when it carries enough (>= 40 chars, >= 4 task terms), else the task prompt's head + the latest tool-call snippets. */
export function buildSearchQuery(state: WorkRecallState): { query: string; source: 'statement' | 'fallback' } {
  const st = state.statement;
  if (st.length >= MIN_STATEMENT_CHARS && taskTerms(st).size >= MIN_STATEMENT_TERMS) return { query: st.length > QUERY_MAX ? st.slice(-QUERY_MAX) : st, source: 'statement' };
  const head = state.prompt.slice(0, FALLBACK_PROMPT_CHARS).trim();
  let tail = state.ring.slice(-FALLBACK_RING).join(' ');
  const room = QUERY_MAX - head.length - 1;
  if (tail.length > room) tail = room > 0 ? tail.slice(-room) : '';   // the most recent snippets win
  return { query: collapse(`${head} ${tail}`), source: 'fallback' };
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
  + 'check checks checked restart restarts '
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

export interface Entry {
  /** dedupe + shown key: the memory file the entry points to, else the line text */
  key: string;
  /** the entry as quoted: an archive index line without its `- ` bullet and without markdown link targets (`[name](memory/name.md) — d` becomes `name — d`), or `name — description` from frontmatter */
  text: string;
  /** where it came from: a line of an archive index, or a memory file no hot-index line links */
  source: 'archive' | 'unindexed';
  /** an archive line whose linked file does not exist (the quote says so; the agent is not sent to open a missing path) */
  missing: boolean;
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

/** `[name](memory/name.md) — d` becomes `name — d`: the link target and the label's brackets go, every other character stays. */
export function stripLinkTargets(text: string): string {
  let out = text;
  if (out.startsWith('[')) {   // the entry's own link: its label may hold nested brackets (`[… [[wiki]] …](memory/x.md)`)
    let depth = 0;
    for (let i = 0; i < out.length; i++) {
      const ch = out[i];
      if (ch === '[') depth++;
      else if (ch === ']' && --depth === 0) {
        const close = out[i + 1] === '(' ? out.indexOf(')', i + 2) : -1;
        if (close > 0) out = out.slice(1, i) + out.slice(close + 1);
        break;
      }
    }
  }
  return out.replace(/\[([^\[\]]*)\]\([^)]*\)/g, '$1').replace(/\]\([^)]*\)/g, '');
}

/** Checkpoint ordering key from the file NAME: `session-resume-<...>-YYYY-MM-DD<letters>` gives its date and suffix; anything else (`resume-<hex>-…`, no parsable date) gives null and never wins. */
export function checkpointStamp(base: string): { date: string; suffix: string } | null {
  if (!base.startsWith('session-resume-')) return null;
  const m = /(?<![0-9])(\d{4})-(\d{2})-(\d{2})([a-z]*)/.exec(base.replace(/\.md$/i, ''));
  if (!m) return null;
  const mo = Number(m[2]); const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return { date: `${m[1]}-${m[2]}-${m[3]}`, suffix: m[4]! };
}
/** > 0 when `a` is the newer checkpoint: date, then suffix order (a < b < … < z < aa), then mtime (only reached for the same date and suffix). */
function compareCheckpoints(a: { stamp: { date: string; suffix: string }; mtimeMs: number }, b: { stamp: { date: string; suffix: string }; mtimeMs: number }): number {
  if (a.stamp.date !== b.stamp.date) return a.stamp.date < b.stamp.date ? -1 : 1;
  if (a.stamp.suffix !== b.stamp.suffix) {
    if (a.stamp.suffix.length !== b.stamp.suffix.length) return a.stamp.suffix.length < b.stamp.suffix.length ? -1 : 1;
    return a.stamp.suffix < b.stamp.suffix ? -1 : 1;
  }
  return a.mtimeMs - b.mtimeMs;
}

export interface CollectOptions {
  /** memory files the per-prompt recall already injected this session (absolute paths or basenames): not candidates */
  injected?: Iterable<string>;
}
export interface CollectResult {
  entries: Entry[];
  /** memory files the hot index(es) already link (the loaded set; none of them is a candidate) */
  loaded: number;
  /** candidates kept, per source */
  sources: { archive: number; unindexed: number };
  /** kept archive lines whose linked file does not exist */
  dangling: number;
}
/** A line that says in its own text that it is history. */
const HISTORY_LINE = /HISTORY ONLY|SUPERSEDED/;

/** A link written in an index file, resolved against the index's own directory (a bare `x.md` is looked up under `memory/`). */
const resolveLink = (rootDir: string, link: string): string => (link.includes('/') ? path.resolve(rootDir, link) : path.join(rootDir, 'memory', link));

/**
 * Every CANDIDATE "matching line" = what the agent does not already have in context: the list lines of each root's archive index (MEMORY.archive.md,
 * then ARCHIVE_INDEX.md), then memories no hot-index line links (frontmatter name + description). The hot index (MEMORY.md) is read only for its
 * links (the loaded set). A candidate whose file is in the loaded set, or was injected by per-prompt recall this session, is dropped.
 */
export function collectEntriesDetailed(env: NodeJS.ProcessEnv, projectDir: string | undefined, io: WorkRecallIO = defaultWorkRecallIO, opts: CollectOptions = {}): CollectResult {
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

  // The loaded set: every memory file a hot index links (the agent has that index in front of it every turn).
  const loaded = new Set<string>();
  for (const root of roots) {
    let lines: IndexLine[] = [];
    try { lines = readIndexFile(path.join(root.dir, 'MEMORY.md'), io); } catch { /* unreadable index */ }
    for (const l of lines) if (l.link) loaded.add(resolveLink(root.dir, l.link));
  }
  const injAbs = new Set<string>(); const injBase = new Set<string>();
  try { for (const p of opts.injected ?? []) if (typeof p === 'string' && p) { injAbs.add(path.resolve(p)); injBase.add(path.basename(p)); } } catch { /* advisory */ }
  const inContext = (abs: string): boolean => loaded.has(abs) || injAbs.has(abs) || injBase.has(path.basename(abs));

  // Archive lines are read first: a retirement decision needs the checkpoint NAMES they list, whether or not the file still exists.
  const archiveLines: Array<{ root: { dir: string; user: boolean }; idx: string; line: IndexLine }> = [];
  for (const root of roots) {
    for (const idx of ARCHIVE_FILES) {
      let lines: IndexLine[] = [];
      try { lines = readIndexFile(path.join(root.dir, idx), io); } catch { /* unreadable index */ }
      for (const line of lines) archiveLines.push({ root, idx, line });
    }
  }
  // Retirement: HISTORY ONLY memories (head or line text) go; of the checkpoints only the NEWEST by the date in its NAME may stay (names without a
  // parsable date never win). The newest is chosen among existing memory files and the checkpoint names archive lines list (a missing file has mtime 0).
  let newest: string | null = null; let best: { stamp: { date: string; suffix: string }; mtimeMs: number } | null = null;
  const consider = (abs: string, mtimeMs: number): void => {
    const stamp = checkpointStamp(path.basename(abs)); if (!stamp) return;
    const cand = { stamp, mtimeMs };
    if (!best || compareCheckpoints(cand, best) > 0) { best = cand; newest = abs; }
  };
  for (const [abs, info] of mem) if (!info.historyOnly) consider(abs, info.mtimeMs);
  for (const a of archiveLines) if (a.line.link && !HISTORY_LINE.test(a.line.text)) { const abs = resolveLink(a.root.dir, a.line.link); if (!mem.get(abs)?.historyOnly) consider(abs, mem.get(abs)?.mtimeMs ?? 0); }
  const retired = (abs: string): boolean => (mem.get(abs)?.historyOnly ?? false) || (isCheckpointName(path.basename(abs)) && abs !== newest);
  const exists = (abs: string): boolean => { if (mem.has(abs)) return true; try { return io.stat(abs) !== null; } catch { return true; } };   // a failing stat is not "missing"

  const entries: Entry[] = []; const seen = new Set<string>();
  const sources = { archive: 0, unindexed: 0 }; let dangling = 0;
  for (const { root, idx, line: l } of archiveLines) {
    const abs = l.link ? resolveLink(root.dir, l.link) : null;
    const key = abs ?? `line:${l.text.slice(0, 120)}`;
    if (seen.has(key)) continue; seen.add(key);
    if (HISTORY_LINE.test(l.text)) continue;
    if (abs && (inContext(abs) || retired(abs))) continue;
    const info = abs ? mem.get(abs) : undefined;
    const terms = info ? new Set([...l.terms, ...info.terms]) : l.terms;
    const missing = !!abs && !exists(abs);
    if (missing) dangling++;
    entries.push({ key, text: stripLinkTargets(l.text), source: 'archive', missing, terms, abs, rel: abs ? relOf(root, abs) : idx, base: abs ? path.basename(abs) : idx });
    sources.archive++;
  }
  for (const d of memDirs) {
    for (const f of d.names) {
      if (seen.has(f.abs) || inContext(f.abs) || retired(f.abs)) continue;
      const info = mem.get(f.abs); if (!info) continue;
      seen.add(f.abs);
      const label = info.name || path.basename(f.abs, '.md');
      entries.push({ key: f.abs, text: info.description ? `${label} — ${info.description}` : label, source: 'unindexed', missing: false, terms: info.terms, abs: f.abs, rel: relOf(d.root, f.abs), base: path.basename(f.abs) });
      sources.unindexed++;
    }
  }
  return { entries, loaded: loaded.size, sources, dangling };
}

export function collectEntries(env: NodeJS.ProcessEnv, projectDir: string | undefined, io: WorkRecallIO = defaultWorkRecallIO, opts: CollectOptions = {}): Entry[] {
  return collectEntriesDetailed(env, projectDir, io, opts).entries;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Entries sharing >= 2 task terms whose idf-weighted coverage clears the floor, best first; entries in `shown` are skipped. A term that occurs in
 * more than max(DF_CAP_MIN, ceil(DF_CAP_FRAC * N)) of the N entries is ignored (it neither counts as shared nor adds to the score).
 */
export function matchEntries(entries: Entry[], task: Set<string>, shown: ReadonlySet<string>): Entry[] {
  if (!entries.length || !task.size) return [];
  const df = new Map<string, number>();
  for (const e of entries) for (const t of e.terms) if (task.has(t)) df.set(t, (df.get(t) ?? 0) + 1);
  if (!df.size) return [];
  const cap = Math.max(DF_CAP_MIN, Math.ceil(DF_CAP_FRAC * entries.length));
  const idf = new Map<string, number>(); for (const [t, n] of df) if (n <= cap) idf.set(t, Math.log(1 + entries.length / n));
  if (!idf.size) return [];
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

export interface ReminderLine { text: string; rel: string; /** the linked file does not exist: the path is followed by `(file not found)` */ missing?: boolean }

/**
 * The reminder prepended to a tool result; the WHOLE string (wrapper included) is <= 900 chars. Entries are quoted as given (the caller strips link
 * targets), cut with an ellipsis. Three entries are shown only when each has >= MIN_ROOM_MULTI chars of room, else two, else one (>= MIN_ENTRY_CHARS).
 */
export function formatWorkRecallReminder(lines: ReminderLine[]): { text: string; shown: number } {
  const open = `<system-reminder>${REMINDER_HEAD}`; const close = '</system-reminder>\n\n';
  for (let n = Math.min(lines.length, WORK_RECALL_LINES); n >= 1; n--) {
    const fixed = open.length + 1 + REMINDER_INTRO.length + close.length;
    const perLine = Math.floor((MAX_REMINDER_CHARS - fixed) / n) - 1;       // -1: the joining newline
    const need = n === 1 ? MIN_ENTRY_CHARS : MIN_ROOM_MULTI;
    const use = lines.slice(0, n); let ok = true;
    const out = use.map((l) => {
      const suffix = ` → ${l.rel}${l.missing ? ' (file not found)' : ''}`;
      const room = Math.min(ENTRY_CUT, perLine - 2 - suffix.length);        // 2 = "- "
      if (room < need) { ok = false; return ''; }
      return `- ${cut(collapse(l.text), room)}${suffix}`;
    });
    if (ok) return { text: `${open}\n${REMINDER_INTRO}\n${out.join('\n')}${close}`, shown: n };
  }
  return { text: `${open}${close}`, shown: 0 };
}

export const reminderHash = (reminder: string): string => createHash('sha256').update(reminder).digest('hex').slice(0, 16);

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Reference search (second part): hits, filters, passage fitting, the reference reminder
// ---------------------------------------------------------------------------------------------------------------------------------------------

/** One kept search hit, ready to quote. `key` = the file (the shown-set key). */
export interface RefHit { key: string; base: string; label: string; tag: string; file: string; start: number; end: number; score: number; text: string }
export interface PendingRefs { hits: RefHit[]; gen: number; at: number; startedCalls: number }

const REFS_HEAD = 'PRIOR CONTEXT (automatic: a search of your memory and past sessions for what you just said you are doing found these passages; they are quoted verbatim — open the cited lines before relying on them, ignore them if they are not about this task):';
const OPEN = '<system-reminder>';
const CLOSE = '</system-reminder>\n\n';

const isTableRow = (line: string): boolean => /^\s*\|.*\|\s*$/.test(line) && (line.match(/\|/g)?.length ?? 0) >= 2;

/**
 * The hit's own text, whitespace-collapsed and cut to `max` chars. Verbatim: nothing is narrowed or re-ordered (no `focusPassage`: it narrowed a
 * passage toward the query and dropped the condition of a conditional rule in the field). A leading frontmatter block is metadata, not passage, and
 * is dropped when body text follows. Cutting never lands inside a markdown table row: trailing rows are dropped whole. A prose cut ends in an
 * ellipsis. Returns '' when not even the first line fits (a table row wider than `max`): such a hit is not quoted.
 */
export function fitPassage(text: string, max: number): string {
  let t = typeof text === 'string' ? text : '';
  const fm = /^\s*---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(t);
  if (fm && collapse(t.slice(fm[0].length)).length >= MIN_REF_PASSAGE) t = t.slice(fm[0].length);
  const lines = t.split(/\r?\n/).map(collapse).filter(Boolean);
  const full = lines.join(' ');
  if (full.length <= max) return full;
  const out: string[] = []; let len = 0;
  for (const line of lines) {
    const add = (out.length ? 1 : 0) + line.length;
    if (len + add <= max - 1) { out.push(line); len += add; continue; }    // -1: room for the ellipsis
    if (isTableRow(line)) break;                                          // never inside a row: this row and the ones after it go
    const room = max - 1 - len - (out.length ? 1 : 0);
    if (room >= 20) { const piece = line.slice(0, room); const sp = piece.lastIndexOf(' '); out.push((sp >= room * 0.6 ? piece.slice(0, sp) : piece).trimEnd()); }
    break;
  }
  return out.length ? `${out.join(' ')}…` : '';
}

/**
 * The reference reminder BODY (no wrapper): the head and up to WORK_RECALL_REFS lines `- [label] path:start-end — passage`, the whole body <= `maxBody`
 * chars. The room is split evenly between the hits; a hit whose passage cannot be quoted (or would get < 60 chars) is dropped and the others share more.
 */
export function formatWorkRecallRefs(hits: RefHit[], maxBody: number): { body: string; shown: RefHit[] } {
  let pool = hits.slice(0, WORK_RECALL_REFS);
  while (pool.length) {
    const prefixes = pool.map((h) => `- [${h.label === 'history' ? historyLabel(h.file) : (h.tag || h.label)}] ${h.file}:${h.start}-${h.end} — `);
    const fixed = REFS_HEAD.length + prefixes.reduce((n, x) => n + 1 + x.length, 0);
    const per = Math.floor((maxBody - fixed) / pool.length);
    if (per < MIN_REF_PASSAGE) { pool = pool.slice(0, -1); continue; }
    const passages = pool.map((h) => fitPassage(h.text, per));
    const bad = passages.findIndex((x) => !x);
    if (bad >= 0) { pool = pool.filter((_, i) => i !== bad); continue; }
    return { body: `${REFS_HEAD}\n${pool.map((_h, i) => `${prefixes[i]}${passages[i]}`).join('\n')}`, shown: pool };
  }
  return { body: '', shown: [] };
}

/** Evidence of a finished reference search: numbers and labels only — never the query or a passage. */
export interface WorkRecallSearchEvent {
  outcome: 'queued' | 'no-hits' | 'below-floor' | 'all-filtered' | 'superseded' | 'error';
  querySource: 'statement' | 'fallback';
  queryChars: number;
  /** the engine's answering path ('none' when it did not answer) */
  mode: RecallModeLabel | 'none';
  /** raw hits the engine returned */
  hits: number;
  /** hits kept after the floor and the filters */
  kept: number;
  topScore: number;
  ms: number;
}
/** Evidence of a delivery: file basenames, corpus labels, scores, a length and a hash — never a passage. */
export interface WorkRecallRefsEvent { shown: string[]; labels: string[]; scores: number[]; chars: number; sha256: string; waitedCalls: number; /** emitted in the same block as an index reminder */ combined: boolean }

/** `<date>-<harness>-<sid8>-seg0001[p2].md` (a session-history document): the first 8 chars of its session id, else null. */
const historySid8 = (file: string): string | null => { const m = /-([0-9a-f]{8})-seg\d+(?:p\d+)?\.md$/.exec(path.basename(file)); return m ? m[1]! : null; };

/** Floor + filters over one engine answer; pure apart from the header read of a memory file (isHistoryOnly). Best score first, one hit per file, at most WORK_RECALL_REFS. */
export function selectRefHits(hits: RecallHit[], ctx: { env: NodeJS.ProcessEnv; shown: ReadonlySet<string>; ring: readonly string[]; injected: Iterable<string>; sessionId?: string }): { passing: number; kept: RefHit[] } {
  const passing = passInjectionFloor(hits, recallMinScore(ctx.env));
  const injAbs = new Set<string>(); const injBase = new Set<string>();
  try { for (const p of ctx.injected) if (typeof p === 'string' && p) { injAbs.add(path.resolve(p)); injBase.add(path.basename(p)); } } catch { /* advisory */ }
  const sid8 = typeof ctx.sessionId === 'string' && ctx.sessionId.length >= 8 ? ctx.sessionId.slice(0, 8).toLowerCase() : null;
  const ringText = ctx.ring.join('\n');
  const kept: RefHit[] = []; const files = new Set<string>();
  for (const h of passing) {
    if (kept.length >= WORK_RECALL_REFS) break;
    const base = path.basename(h.abs); const abs = path.resolve(h.abs);
    if (files.has(abs)) continue;
    if (injAbs.has(abs) || injBase.has(base)) continue;                          // the per-prompt recall already put it in front of the agent
    if (ctx.shown.has(h.abs) || ctx.shown.has(abs)) continue;                    // this lens already quoted it
    if (base.length >= 5 && ringText.includes(base)) continue;                   // the agent is reading / editing it right now
    if (h.label === 'history') { const f = historySid8(h.abs); if (sid8 && f && f.toLowerCase() === sid8) continue; }   // this very session
    else if (h.label === 'memory' || h.label === 'peer-memory') {
      if (base === 'MEMORY.md') continue;                                        // the hot index: in context every turn
      if (isCheckpointName(base) || isHistoryOnly(h.abs)) continue;              // a retired checkpoint / history-only memory
    }
    files.add(abs);
    kept.push({ key: h.abs, base, label: h.label, tag: h.tag ?? '', file: h.file, start: h.start, end: h.end, score: h.score, text: h.text });
  }
  return { passing: passing.length, kept };
}

/** Evidence of an injected reminder: numbers, file basenames and a hash only — never entry text. */
export interface WorkRecallReminderEvent { calls: number; entriesScanned: number; matched: number; shown: string[]; chars: number; sha256: string; ms: number; /** memory files in the loaded set (linked by the hot index) that were excluded as candidates */ loaded: number; /** candidates scanned per source */ sources: { archive: number; unindexed: number }; /** kept archive lines whose linked file does not exist */ dangling: number }
/** Evidence of a fire that emitted nothing ("0 reminders" must be distinguishable from "never ran"): numbers only. */
export interface WorkRecallPassReport { outcome: 'no-new-entries'; calls: number; entriesScanned: number; matched: number; ms: number }

export interface ApplyWorkRecallArgs<R extends { content: string; metadata?: any }> {
  env?: NodeJS.ProcessEnv;
  result: R;
  state: WorkRecallState;
  projectDir?: string;
  now?: () => number;
  io?: WorkRecallIO;
  /** memory files the per-prompt recall injected this session (called at fire time only; absolute paths or basenames) */
  injectedFiles?: () => Iterable<string>;
  /** the visible text of the assistant step that issued this tool call (see `workRecallStepText`); the lens keeps the latest non-empty one */
  statement?: string;
  /** the current session id (a history hit of this very session is not quoted) */
  sessionId?: () => string | undefined;
  /** the reference search (default: the per-prompt recall engine). Tests inject a fake; it must not be a model call. */
  search?: (query: string) => Promise<RecallResult>;
  onFire?: (e: WorkRecallReminderEvent) => void;
  onPass?: (r: WorkRecallPassReport) => void;
  onSearch?: (e: WorkRecallSearchEvent) => void;
  onRefs?: (e: WorkRecallRefsEvent) => void;
}

/** Start the ONE background reference search (never awaited; every error swallowed; single-flight). */
function startRefSearch<R extends { content: string; metadata?: any }>(a: ApplyWorkRecallArgs<R>, env: NodeJS.ProcessEnv, now: number): void {
  const st = a.state;
  if (st.searchStartedAt !== null && now - st.searchStartedAt < SEARCH_STALE_MS) return;           // single-flight
  const { query, source } = buildSearchQuery(st);
  // A fallback query made of a content-free prompt and tool-call noise ("ok go ahead", `ls`, `git status`) still scores above the floor against some
  // memory (field check 2026-12-10: 0.72 / 0.68 for such a query): it must carry as many task terms as a statement needs, or no search is started.
  if (!query || (source === 'fallback' && taskTerms(query).size < MIN_STATEMENT_TERMS)) return;
  const token = ++st.searchToken; const gen = st.generation; const startedCalls = st.calls; st.searchStartedAt = now;
  const t0 = Date.now();
  const emit = (e: Omit<WorkRecallSearchEvent, 'querySource' | 'queryChars' | 'ms'>): void => {
    try { a.onSearch?.({ ...e, querySource: source, queryChars: query.length, ms: Date.now() - t0 }); } catch { /* observability only */ }
  };
  const settle = (res: RecallResult | null): void => {
    try {
      if (token === st.searchToken) st.searchStartedAt = null;
      if (!res) { emit({ outcome: 'error', mode: 'none', hits: 0, kept: 0, topScore: 0 }); return; }
      const raw = Array.isArray(res.hits) ? res.hits : [];
      const mode = recallModeLabel(res.mode, res.waitedMs ?? 0);
      const top = Math.round((raw[0]?.score ?? 0) * 100) / 100;
      if (token !== st.searchToken || gen !== st.generation) { emit({ outcome: 'superseded', mode, hits: raw.length, kept: 0, topScore: top }); return; }
      if (!raw.length) { emit({ outcome: 'no-hits', mode, hits: 0, kept: 0, topScore: 0 }); return; }
      let injected: Iterable<string> = []; try { injected = a.injectedFiles?.() ?? []; } catch { /* advisory */ }
      let sessionId: string | undefined; try { sessionId = a.sessionId?.(); } catch { /* advisory */ }
      const sel = selectRefHits(raw, { env, shown: st.shown, ring: st.ring, injected, sessionId });
      if (!sel.passing) { emit({ outcome: 'below-floor', mode, hits: raw.length, kept: 0, topScore: top }); return; }
      if (!sel.kept.length) { emit({ outcome: 'all-filtered', mode, hits: raw.length, kept: 0, topScore: top }); return; }
      st.pendingRefs = { hits: sel.kept, gen, at: (a.now ?? Date.now)(), startedCalls };
      emit({ outcome: 'queued', mode, hits: raw.length, kept: sel.kept.length, topScore: top });
    } catch { /* advisory */ }
  };
  try {
    const run = a.search ?? ((q: string) => recallQueryDetailed(q, { env, projectDir: a.projectDir }));
    Promise.resolve(run(query)).then((r) => settle(r ?? null), () => settle(null));
  } catch { settle(null); }
}

/**
 * The lens: returns `result` itself unless the lever is on AND something is to be said on this plain (non-blocking) string result:
 *  - the throttle is due and the index part has something to say (the first fire of a task always emits; later ones only when a candidate not shown
 *    before this session matches), and/or
 *  - a finished reference search waits (delivered on the next eligible result, no throttle wait, <= 10 min old, same task).
 * At a due fire the lens also starts ONE background reference search (`CORTEX_WORK_RECALL_SEARCH`, default on): it is never awaited here.
 * Call `noteToolCall` for the same tool call first.
 */
export function applyWorkRecall<R extends { content: string; metadata?: any }>(a: ApplyWorkRecallArgs<R>): R {
  const env = a.env ?? process.env;
  if (!workRecallEnabled(env)) return a.result;
  try {
    if (a.result.metadata?.loopToolBlock || typeof a.result.content !== 'string') return a.result;   // the fire is NOT consumed: the next plain result gets it
    const st = a.state;
    const searchOn = workRecallSearchEnabled(env);
    if (searchOn && a.statement) setWorkRecallStatement(st, a.statement);
    const now = (a.now ?? Date.now)();
    const t0 = Date.now();
    const due = workRecallDue(st, env, now);
    let idx: { text: string; listed: Entry[]; entries: number; matched: number; loaded: number; sources: { archive: number; unindexed: number }; dangling: number } | null = null;
    if (due) {
      const first = st.taskFires === 0;
      st.sinceFire = 0; st.lastFireAt = now; st.taskFires++;
      let injected: Iterable<string> = [];
      try { injected = a.injectedFiles?.() ?? []; } catch { /* advisory: no exclusion */ }
      const { entries, loaded, sources, dangling } = collectEntriesDetailed(env, a.projectDir, a.io ?? defaultWorkRecallIO, { injected });
      const matches = matchEntries(entries, taskTerms(`${st.prompt} ${st.ring.join(' ')}`), st.shown);
      if (!first && !matches.length) {
        try { a.onPass?.({ outcome: 'no-new-entries', calls: st.calls, entriesScanned: entries.length, matched: 0, ms: Date.now() - t0 }); } catch { /* observability only */ }
      } else {
        const r = formatWorkRecallReminder(matches.slice(0, WORK_RECALL_LINES).map((e) => ({ text: e.text, rel: e.rel, missing: e.missing })));
        idx = { text: r.text, listed: matches.slice(0, r.shown), entries: entries.length, matched: matches.length, loaded, sources, dangling };
      }
    }

    // A finished reference search waits for the next eligible result (no throttle wait); a stale or other-task one is dropped.
    let refs: { body: string; shown: RefHit[]; waited: number } | null = null;
    const pend = st.pendingRefs;
    if (pend) {
      if (pend.gen !== st.generation || now - pend.at > PENDING_TTL_MS || (!idx && st.injections >= workRecallSessionMax(env))) st.pendingRefs = null;
      else {
        const room = idx ? Math.min(MAX_REFS_CHARS, MAX_COMBINED_CHARS - idx.text.length - 1) : MAX_REFS_CHARS - OPEN.length - CLOSE.length;
        const f = formatWorkRecallRefs(pend.hits, room);
        st.pendingRefs = null;
        if (f.shown.length) refs = { body: f.body, shown: f.shown, waited: Math.max(0, st.calls - pend.startedCalls) };
      }
    }

    if (due && searchOn) startRefSearch(a, env, now);        // after delivery: the slot is free again; the result lands on a LATER tool result

    if (!idx && !refs) return a.result;
    let text: string;
    if (idx && refs) text = `${idx.text.slice(0, idx.text.length - CLOSE.length)}\n${refs.body}${CLOSE}`;
    else if (idx) text = idx.text;
    else text = `${OPEN}${refs!.body}${CLOSE}`;
    st.injections++;                                          // one block = one injection against the session cap
    if (idx) {
      st.markShown(idx.listed.map((e) => e.key));
      try {
        a.onFire?.({ calls: st.calls, entriesScanned: idx.entries, matched: idx.matched, shown: idx.listed.map((e) => e.base), chars: idx.text.length, sha256: reminderHash(idx.text), ms: Date.now() - t0, loaded: idx.loaded, sources: idx.sources, dangling: idx.dangling });
      } catch { /* observability only */ }
    }
    if (refs) {
      st.markShown(refs.shown.map((h) => h.key));
      try { a.onRefs?.({ shown: refs.shown.map((h) => h.base), labels: refs.shown.map((h) => h.label), scores: refs.shown.map((h) => Math.round(h.score * 100) / 100), chars: text.length, sha256: reminderHash(text), waitedCalls: refs.waited, combined: !!idx }); } catch { /* observability only */ }
    }
    return { ...a.result, content: text + a.result.content };
  } catch { return a.result; }
}
