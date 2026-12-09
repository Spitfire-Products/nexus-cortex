/**
 * Mid-loop WORK RECALL (2026-12-09; spec docs/RECALL_STANDING_RULES_SPEC.md "Mid-loop work recall").
 *
 * While the agent works through tool calls, a helper model turns a digest of the work in progress into at most two archive searches, the
 * existing recall engine (promptRecall.recallQuery) runs them over memory + session history, the helper JUDGES the candidates, and only a
 * high-confidence pointer is queued. The lens then PREPENDS it, once, to the NEXT tool result as a <system-reminder> — the same tail-only,
 * cache-safe channel as the standing-rule lens. Advisory only: it never blocks, prevents or rewrites a call.
 *
 * Never delays a tool result: the search + helper pass is started WITHOUT awaiting (all errors swallowed); the lens only prepends an
 * already-computed pending reminder. Everything fails open.
 *
 * Dark by default (CORTEX_WORK_RECALL === 'true' AND CORTEX_RECALL === 'true'; in no profile bundle). With the lever off every function
 * returns the SAME object it was given, reads nothing and starts nothing (bench/headless byte-identity).
 */
import path from 'path';
import { focusPassage, isCheckpointName, isHistoryOnly, recallEnabled, recallQuery, type RecallHit } from './promptRecall.js';

export const WORK_RECALL_RING = 12;          // recent activity snippets kept
const MAX_PROMPT_CHARS = 400;
const MAX_DIGEST_CHARS = 3000;
const MAX_SNIPPET_CHARS = 220;
const MAX_CANDIDATES = 8;
const CANDIDATE_TEXT_CHARS = 420;
const PASSAGE_CHARS = 200;
const MAX_REMINDER_CHARS = 900;
const MAX_QUERIES = 2;
const MIN_QUERY_CHARS = 8;
const MAX_SHOWN = 500;

const REMINDER_HEAD = 'PRIOR CONTEXT (automatic: a background check of the work in progress against your memory and past sessions found a likely relevant earlier decision or result. Open the cited lines before continuing; ignore if it is not about this task):';

export const workRecallEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.CORTEX_WORK_RECALL === 'true' && recallEnabled(env);

const intEnv = (v: string | undefined, d: number, min: number, max = Number.MAX_SAFE_INTEGER): number => {
  const n = Number(v); return Number.isFinite(n) && n >= min ? Math.min(max, Math.floor(n)) : d;
};
const numEnv = (v: string | undefined, d: number, min = 0): number => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n >= min ? n : d; };
export const workRecallEvery = (env: NodeJS.ProcessEnv = process.env): number => intEnv(env.CORTEX_WORK_RECALL_EVERY, 6, 2);
export const workRecallMinIntervalS = (env: NodeJS.ProcessEnv = process.env): number => numEnv(env.CORTEX_WORK_RECALL_MIN_INTERVAL_S, 90, 0);
export const workRecallMinScore = (env: NodeJS.ProcessEnv = process.env): number => numEnv(env.CORTEX_WORK_RECALL_MIN_SCORE, 0.7, 0);
export const workRecallMax = (env: NodeJS.ProcessEnv = process.env): number => intEnv(env.CORTEX_WORK_RECALL_MAX, 2, 1, 3);
export const workRecallSessionMax = (env: NodeJS.ProcessEnv = process.env): number => intEnv(env.CORTEX_WORK_RECALL_SESSION_MAX, 12, 1);

export interface WorkRecallPick { key: string; label: string; file: string; start: number; end: number; text: string; why: string }
export interface WorkRecallCandidate { key: string; hit: RecallHit }

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();
const cut = (t: string, max: number): string => (t.length <= max ? t : `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`);

/** The most informative short field of a tool call's input (null when the call carries nothing worth searching for). */
export function activitySnippet(toolName: string, input: unknown): string | null {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const s = (k: string): string => (typeof i[k] === 'string' ? collapse(i[k] as string) : '');
  const detail = s('description') || (s('command') ? cut(s('command'), 200) : '') || s('file_path') || s('pattern') || s('query') || s('prompt');
  const name = typeof toolName === 'string' ? toolName : '';
  const out = detail ? `${name}: ${cut(detail, MAX_SNIPPET_CHARS)}` : name;
  return out ? out : null;
}

export class WorkRecallState {
  ring: string[] = [];
  prompt = '';
  calls = 0;
  sinceRun = 0;
  lastRunAt: number | null = null;
  inflight = false;
  pending: { picks: WorkRecallPick[]; reminder: string } | null = null;
  shown = new Set<string>();
  injections = 0;
  /** bumped on a new user prompt: a pass that started under an older prompt drops its result */
  generation = 0;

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

/** A new user prompt starts a new task: the activity ring and any queued pointer belong to the old one. Same prompt text = no-op. */
export function setWorkRecallPrompt(state: WorkRecallState, prompt: string): void {
  const p = typeof prompt === 'string' ? collapse(prompt).slice(0, MAX_PROMPT_CHARS) : '';
  if (p === state.prompt) return;
  state.prompt = p; state.ring = []; state.pending = null; state.sinceRun = 0; state.generation++;
}

/** What the helper reads: the user's prompt (<= 400 chars) + the most recent activity, oldest first, <= ~3000 chars in total. */
export function buildDigest(state: WorkRecallState): string {
  const head = `USER PROMPT OF THIS TASK: ${state.prompt.slice(0, MAX_PROMPT_CHARS)}\n\nMOST RECENT WORK (oldest first):\n`;
  let room = MAX_DIGEST_CHARS - head.length; const keep: string[] = [];
  for (let i = state.ring.length - 1; i >= 0; i--) {   // newest first until the budget is gone
    const line = `- ${state.ring[i]}`;
    if (line.length + 1 > room) break;
    keep.push(line); room -= line.length + 1;
  }
  return (head + keep.reverse().join('\n')).trim();
}

export function buildQueriesPrompt(digest: string): string {
  return `You watch a coding agent at work and prepare searches of its archive of PAST sessions, decisions and rules. Read the digest of what it is doing right now.

${digest}

Reply in EXACTLY this line format, no other text:
TASK: <one sentence: what is being worked on and the decision being made>
QUERY: <search 1>
QUERY: <search 2>

Each search is 6-18 words naming the concrete subject (component, file, feature, error, account, rule) the way an earlier discussion of it would have been worded. No ids, hashes or shell syntax. Give at most 2 QUERY lines. If the work is routine with nothing to look up, reply with just "TASK:" and nothing after it.`;
}

/** `TASK: …` / `QUERY: …` lines → { task, queries (max 2) }. An empty TASK means routine work: no queries. Never throws. */
export function parseQueries(text: string): { task: string; queries: string[] } {
  const none = { task: '', queries: [] as string[] };
  if (typeof text !== 'string') return none;
  const t = /^\s*TASK:[ \t]*(.*)$/im.exec(text);
  const task = collapse(t?.[1] ?? '');
  if (!task) return none;
  const queries: string[] = [];
  for (const m of text.matchAll(/^\s*QUERY:[ \t]*(.*)$/gim)) {
    const q = collapse(m[1] ?? '');
    if (q.length >= MIN_QUERY_CHARS && !queries.includes(q)) queries.push(q);
    if (queries.length >= MAX_QUERIES) break;
  }
  return { task, queries };
}

export function buildJudgePrompt(task: string, candidates: string[]): string {
  return `You decide whether archive passages are worth interrupting a coding agent for. You get its CURRENT TASK and numbered CANDIDATES from past sessions and memory. Pick a candidate only if it states an earlier decision, instruction, rule, result, cause or location of a resource that bears DIRECTLY on the current task, so that the agent would otherwise repeat work, contradict a decision or miss a known fact. Topical similarity alone is NOT enough.

CURRENT TASK: ${task}

CANDIDATES:
${candidates.map((c, i) => `${i + 1}. ${c}`).join('\n')}

Reply in EXACTLY this line format, no other text, one line per pick:
PICK: <number> | high|medium | <why, at most 15 words>
Reply NONE when nothing qualifies (the usual case).`;
}

/** `PICK: <n> | high|medium | <why>` lines → picks with 1-based ids within 1..n. NONE / garbage → []. Never throws. */
export function parseJudge(text: string, n: number): Array<{ id: number; confidence: 'high' | 'medium'; why: string }> {
  const out: Array<{ id: number; confidence: 'high' | 'medium'; why: string }> = [];
  if (typeof text !== 'string') return out;
  for (const m of text.matchAll(/^\s*PICK:?[ \t]*#?(\d+)[ \t]*\|[ \t]*(high|medium)\b[ \t]*(?:\|[ \t]*(.*))?$/gim)) {
    const id = Number(m[1]);
    if (!Number.isInteger(id) || id < 1 || id > n || out.some((p) => p.id === id)) continue;
    out.push({ id, confidence: m[2]!.toLowerCase() as 'high' | 'medium', why: collapse(m[3] ?? '').slice(0, 160) });
  }
  return out;
}

/** The reminder prepended to a tool result; total <= 900 chars. */
export function formatWorkRecallReminder(picks: WorkRecallPick[], task?: string): string | null {
  const use = picks.slice(0, 3);
  if (!use.length) return null;
  const open = `<system-reminder>${REMINDER_HEAD}`;
  const close = '</system-reminder>\n\n';
  const budget = Math.floor((MAX_REMINDER_CHARS - open.length - close.length) / use.length) - 1;
  const lines = use.map((p) => {
    const head = `- [${p.label}] ${p.file}:${p.start}-${p.end} — `;
    const why = p.why ? ` — ${p.why}` : '';
    const room = Math.max(0, Math.min(PASSAGE_CHARS, budget - head.length - why.length));
    const passage = room >= 20 ? cut(collapse(focusPassage(collapse(p.text), task, PASSAGE_CHARS)), room) : '';
    return cut(`${head}${passage}${why}`, budget);
  });
  const out = `${open}\n${lines.join('\n')}${close}`;
  return out.length <= MAX_REMINDER_CHARS ? out : `${open}\n${cut(lines.join('\n'), MAX_REMINDER_CHARS - open.length - close.length - 1)}${close}`;
}

export interface WorkRecallDeps {
  env?: NodeJS.ProcessEnv;
  projectDir?: string;
  queries?: (digest: string) => Promise<{ task: string; queries: string[] }>;
  judge?: (task: string, candidates: string[]) => Promise<Array<{ id: number; confidence: 'high' | 'medium'; why: string }>>;
  /** defaults to promptRecall.recallQuery over the same env/projectDir */
  search?: (query: string) => Promise<RecallHit[]>;
  now?: () => number;
  /** true when the file is already in the live context (e.g. cited by the per-prompt recall block) */
  alreadyInContext?: (file: string) => boolean;
  /** ENGAGEMENT EVIDENCE (field 2026-12-09: a pass that injects nothing left no trace, so "0 reminders" could not be told apart from "never ran").
   *  Called once per background pass with numbers only — never text. */
  onPass?: (r: WorkRecallPassReport) => void;
}

/** One background pass, numbers only: why it ended and how far it got. */
export interface WorkRecallPassReport { outcome: 'queued' | 'no-queries' | 'no-candidates' | 'no-high-pick' | 'superseded' | 'error'; queries: number; candidates: number; picks: number; ms: number }

const keyOf = (h: RecallHit): string => `${h.file}:${h.start}`;
const candidateText = (h: RecallHit): string => `[${h.tag ?? h.label}] ${h.file}:${h.start}-${h.end} — ${cut(collapse(h.text ?? ''), CANDIDATE_TEXT_CHARS)}`;

function retired(h: RecallHit): boolean {
  if (h.label === 'skill' || h.label === 'knowledge' || h.label === 'history') return false;
  return isCheckpointName(path.basename(h.abs)) || isHistoryOnly(h.abs);
}

/** One background pass: digest → queries → search → filter → judge → pending. Never throws; always clears `inflight`. */
export async function runPass(state: WorkRecallState, deps: WorkRecallDeps): Promise<void> {
  const gen = state.generation;
  const t0 = Date.now(); const rep: WorkRecallPassReport = { outcome: 'error', queries: 0, candidates: 0, picks: 0, ms: 0 };
  try {
    const env = deps.env ?? process.env;
    if (!deps.queries || !deps.judge) return;
    const { task, queries } = await deps.queries(buildDigest(state));
    rep.queries = queries?.length ?? 0;
    if (!queries?.length) { rep.outcome = 'no-queries'; return; }
    const search = deps.search ?? ((q: string) => recallQuery(q, { env, projectDir: deps.projectDir }));
    const floor = workRecallMinScore(env);
    const seen = new Set<string>(); const seenFiles = new Set<string>(); const pool: WorkRecallCandidate[] = [];
    for (const q of queries.slice(0, MAX_QUERIES)) {
      let hits: RecallHit[] = [];
      try { hits = (await search(q)) ?? []; } catch { continue; }
      for (const h of hits) {
        if (pool.length >= MAX_CANDIDATES) break;
        if (!h || typeof h.file !== 'string' || !(h.score >= floor)) continue;
        const key = keyOf(h);
        if (seen.has(key) || state.shown.has(key) || seenFiles.has(h.file)) continue;
        try { if (retired(h) || deps.alreadyInContext?.(h.file)) continue; } catch { continue; }
        seen.add(key); seenFiles.add(h.file); pool.push({ key, hit: h });
      }
    }
    rep.candidates = pool.length;
    if (!pool.length) { rep.outcome = 'no-candidates'; return; }
    const verdict = await deps.judge(task || queries.join(' | '), pool.map((c) => candidateText(c.hit)));
    const picks: WorkRecallPick[] = [];
    for (const v of verdict ?? []) {
      const c = v.confidence === 'high' ? pool[v.id - 1] : undefined;
      if (!c || picks.some((p) => p.key === c.key)) continue;
      picks.push({ key: c.key, label: c.hit.tag ?? c.hit.label, file: c.hit.file, start: c.hit.start, end: c.hit.end, text: c.hit.text ?? '', why: collapse(v.why ?? '').slice(0, 120) });
    }
    const use = picks.slice(0, workRecallMax(env));
    const reminder = formatWorkRecallReminder(use, task);
    rep.picks = use.length;
    if (reminder && gen === state.generation) { state.pending = { picks: use, reminder }; rep.outcome = 'queued'; }
    else rep.outcome = reminder ? 'superseded' : 'no-high-pick';
  } catch { rep.outcome = 'error'; /* fail open: a pass that errors queues nothing */ } finally {
    state.inflight = false;
    if (deps.queries && deps.judge) { rep.ms = Date.now() - t0; try { deps.onPass?.(rep); } catch { /* observability only */ } }
  }
}

/**
 * Record a tool call and, when a pass is due, START one without awaiting it. Returns the started pass (tests await it; the orchestrator
 * ignores it) or null. Lever off ⇒ nothing is recorded or started.
 */
export function noteToolCall(state: WorkRecallState, toolUse: { name: string; input: unknown }, deps: WorkRecallDeps): Promise<void> | null {
  const env = deps.env ?? process.env;
  if (!workRecallEnabled(env)) return null;
  try {
    state.record(activitySnippet(toolUse?.name, toolUse?.input));
    state.calls++; state.sinceRun++;
    if (state.inflight || state.pending || !deps.queries || !deps.judge) return null;
    if (state.injections >= workRecallSessionMax(env)) return null;
    if (state.sinceRun < workRecallEvery(env) || state.ring.length < 2) return null;
    const now = (deps.now ?? Date.now)();
    if (state.lastRunAt !== null && now - state.lastRunAt < workRecallMinIntervalS(env) * 1000) return null;
    state.inflight = true; state.lastRunAt = now; state.sinceRun = 0;
    const p = runPass(state, deps).catch(() => { state.inflight = false; });
    return p;
  } catch { state.inflight = false; return null; }
}

export interface ApplyWorkRecallArgs<R extends { content: string; metadata?: any }> {
  env?: NodeJS.ProcessEnv;
  result: R;
  state: WorkRecallState;
  /** engagement evidence hook (the orchestrator banks a steering_injected event): the `file:start` keys that were shown */
  onFire?: (keys: string[]) => void;
}

/** The lens: returns `result` itself unless the lever is on AND a pointer is pending AND the result is a plain (non-blocking) string. */
export function applyWorkRecall<R extends { content: string; metadata?: any }>(a: ApplyWorkRecallArgs<R>): R {
  const env = a.env ?? process.env;
  if (!workRecallEnabled(env)) return a.result;
  try {
    const pending = a.state.pending;
    if (!pending) return a.result;
    if (a.result.metadata?.loopToolBlock || typeof a.result.content !== 'string') return a.result;
    const keys = pending.picks.map((p) => p.key);
    a.state.pending = null; a.state.markShown(keys); a.state.injections++;
    try { a.onFire?.(keys); } catch { /* observability only */ }
    return { ...a.result, content: pending.reminder + a.result.content };
  } catch { return a.result; }
}
