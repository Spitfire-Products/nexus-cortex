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
 * REFERENCE search keyed on "the interleaved statements you used to make or your tool calls". At a due fire the per-prompt recall engine
 * (`recallQueryDetailed`, same corpora / budget / lexical fallback / floor, plus the staged checkpoint corpus) is started in the background
 * (fire-and-forget, single-flight, never awaited by the tool result that started it); up to 2 passages that clear the per-prompt injection floor, are
 * not already in front of the agent AND agree lexically with the query are quoted VERBATIM on a LATER tool result. NO model, NO judge.
 * 4.141.29 (field evidence E1-E3 of 4 searches on 4.141.28): the query is THE WORK — the last tool-call snippets first, the agent's statement only when it
 * names subject terms, the task prompt only when it is a real typed request (never a scheduled / poll prompt); every hit must share >= 2 subject terms
 * with the query (one of them rare among the candidates); the newest checkpoint (by the date in its name) is searchable.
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
  commitLabel, commitPassage, historyLabel, isCheckpointName, isConflictFile, isHistoryOnly, passInjectionFloor, recallEnabled, recallMinScore, recallModeLabel, recallQueryDetailed, shouldRecallPrompt, stemTerm,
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
const QUERY_MAX = 500;                       // the engine cuts a query here anyway
const QUERY_RING = 6;                        // (a) the last N activity-ring snippets are the tool-call part of the query ...
const MIN_RING_FOR_TOOLS = 2;                // ... when the ring holds at least this many
const QUERY_TOOLS_MAX = 260;                 // room of the tool-call part (the most recent snippets win); the statement and the prompt share the rest
const QUERY_STATEMENT_MAX = 120;             // room of the statement part (its LAST chars)
const QUERY_PROMPT_MAX = 200;                // room of the typed task prompt (its FIRST chars)
const MIN_QUERY_PART = 20;                   // a statement / prompt part needs at least this much room and (statement) this many chars
const MIN_STATEMENT_SUBJECTS = 2;            // a statement joins the query only when it names at least this many subject terms (E2: a stance is not a subject)
/** A hit is kept only when it shares at least this many DISTINCT subject terms with the query (one of them rare among the candidates). Start value. */
export const WORK_RECALL_MIN_SHARED = 2;
/**
 * A query with fewer distinct subject terms than this starts no search (the old thin-fallback guard, now counted in subject terms): field check
 * 2026-12-10, a 34-char query (`job.sh ls`, `mail.py read`) still scored 0.82 / 0.78 against unrelated memory. A statement is held to the lower bar
 * MIN_STATEMENT_SUBJECTS before it may join the query at all. Start value.
 */
export const WORK_RECALL_MIN_QUERY_TERMS = 4;
const MAX_TERM_TEXT = 6000;                  // subject terms are taken from at most this much of a text
/** Raw-record corpora (session history, commit messages) are held to a stricter agreement gate and a smaller share (field 2026-12-10, one machine: all 6 quoted passages were another agent's session history, 0.74-0.78, none useful; its own memory never surfaced). */
export const WORK_RECALL_MIN_SHARED_RAW = 3;
export const WORK_RECALL_MAX_RAW = 1;        // of the quoted passages at most this many may be raw records; curated labels (memory, skill, knowledge) fill first
/**
 * RARITY is judged against the STORE, not against the few floor-passing candidates: the document frequency of a term is counted over ALL RAW HITS the
 * engine returned for the search (typically ~300 passages). A shared term is "rare" when it occurs in at least the hit itself and in at most this
 * fraction of the raw hits; with fewer than WORK_RECALL_RARE_MIN_RAW raw hits the rule is "at most half" (and a lone raw hit makes every term rare: no
 * contrast to judge by). Field case 2026-12-10: a history passage shared the genuine subject terms "macbook", "memory", "work" with the query and
 * was useless: those words occur all over that agent's store, so they must not carry a match. Start values, uncalibrated.
 */
/** A passage with fewer than this many chars left after its boilerplate (frontmatter, headings, role / time markers) is dropped (field 2026-12-10: two history hits tied at 0.74 were only the header block of a session document: a title line with the harness name, "session", "segment", the date, and a `## hh:mm UTC operator` marker). */
export const WORK_RECALL_MIN_BODY_CHARS = 60;
/**
 * LESSONS FIRST. Operator 2026-12-09, verbatim: "you seem to be closing in on something the decisions store and prior decisions injection already does.
 * In the past we learned that injecting what perviously did not work was a better signal than injecting decisions that suceeded." The decision-prior
 * lens (`training/DecisionPriorInjector.ts`) is keyed on the tool call and emits ONLY when a prior failed; field data agree: of 17 passages quoted on
 * 4.141.28 the only useful ones were CAUTIONARY lessons, every descriptive / topical / other-session passage was noise. A hit is a LESSON when it is a
 * memory whose frontmatter `type` (or `metadata.type`) is `feedback` or whose file name starts with one of LESSON_FILE_PREFIXES, or when its passage
 * (boilerplate stripped) carries a caution marker (CAUTION_WORDS, word-bounded, case-insensitive, or the red-circle marker). Lessons take the normal
 * gate; an OTHER passage is quoted only when no lesson qualified in the search, at most one, with >= WORK_RECALL_OTHER_MIN_SHARED shared subject terms of
 * which >= WORK_RECALL_OTHER_MIN_RARE are rare.
 */
export const LESSON_FILE_PREFIXES = ['feedback-', 'trap-', 'lesson-', 'never-', 'dont-'];
export const CAUTION_WORDS = ['never', 'do not', "don't", 'must not', 'avoid', 'instead of', 'failed', 'fails', 'failure', 'broke', 'broken', 'wrong', 'mistake', 'trap', 'gotcha', 'caution', 'warning', 'regression', 'rejected', 'refused', 'lost', 'corrupt', 'wiped', 'did not work', 'does not work', "doesn't work", 'not supported'];
const CAUTION_RE = new RegExp(`(?:\\b(?:${CAUTION_WORDS.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')).join('|')})\\b)|\u{1F534}`, 'iu');
export const WORK_RECALL_OTHER_MIN_SHARED = 3;
export const WORK_RECALL_OTHER_MIN_RARE = 2;
/** Raw records are quoted with this prefix so an imperative inside a past session cannot read as a live instruction. */
export const RAW_QUOTE_PREFIX = '(from a past session) ';
export const WORK_RECALL_RARE_FRAC = 0.10;
export const WORK_RECALL_RARE_MIN_RAW = 20;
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

export interface SearchQuery {
  query: string;
  /** which of the three sources the query was built from, in query order, joined with `+`: `tools`, `statement`, `prompt` (e.g. `tools+statement`) */
  source: string;
  /** the query's subject terms (the agreement gate's reference set) */
  terms: Set<string>;
}

/** The last `room` chars of a statement, starting at a word boundary when the cut lands inside a word. */
function lastChars(text: string, room: number): string {
  if (text.length <= room) return text;
  const piece = text.slice(-room); const sp = piece.indexOf(' ');
  return (sp > 0 && sp < 30 ? piece.slice(sp + 1) : piece).trim();
}

/**
 * The search query is THE WORK, from up to three sources in this order, <= 500 chars in all:
 *  (a) TOOL CALLS: the last 6 activity-ring snippets (each already holds the call's description / command / file path / pattern / query), the most
 *      recent winning the room; included whenever the ring holds >= 2 snippets (field E1: a tool-first agent writes no text, and its one useful hit
 *      came from the content of its tool calls);
 *  (b) the agent's STATEMENT, only when it has >= 20 chars and names >= 2 subject terms (E2: a concession paragraph describes a stance, not the
 *      subject; a statement with fewer subject terms is dropped). The reading of "not already in (a)'s term set OR also in (a)": a term is either in
 *      (a) or not, so every distinct subject term of the statement counts;
 *  (c) the TASK PROMPT's first 200 chars, only when it is a real typed request: a scheduled / poll / machine prompt contributes nothing (E1: the
 *      "[mail poll] ..." boilerplate pulled a mail-poll memory). Same detector as the per-prompt recall (`shouldRecallPrompt`).
 * null = nothing qualifies, or the query would carry fewer than WORK_RECALL_MIN_QUERY_TERMS subject terms (too thin to search on): no search, no event.
 */
export function buildSearchQuery(state: WorkRecallState): SearchQuery | null {
  const parts: string[] = []; const used: string[] = []; let room = QUERY_MAX;
  const put = (name: string, text: string): void => { parts.push(text); used.push(name); room -= text.length + 1; };
  const ring = state.ring.slice(-QUERY_RING).map(collapse).filter(Boolean);
  if (ring.length >= MIN_RING_FOR_TOOLS) {
    const picked: string[] = []; let len = 0; const cap = Math.min(QUERY_TOOLS_MAX, room);
    for (let i = ring.length - 1; i >= 0; i--) {
      const sn = ring[i]!; const need = sn.length + (picked.length ? 1 : 0);
      if (len + need <= cap) { picked.unshift(sn); len += need; continue; }
      const left = cap - len - 1;                                              // the next older snippet no longer fits whole: its head fills what is left
      if (picked.length && left >= 40) picked.unshift(sn.slice(0, left).trimEnd());
      if (!picked.length) picked.unshift(sn.slice(0, cap));
      break;
    }
    put('tools', picked.join(' '));
  }
  const stRoom = Math.min(QUERY_STATEMENT_MAX, room - 1);
  if (state.statement.length >= MIN_QUERY_PART && stRoom >= MIN_QUERY_PART) {
    const piece = lastChars(state.statement, stRoom);
    if (subjectTerms(piece).size >= MIN_STATEMENT_SUBJECTS) put('statement', piece);
  }
  const prRoom = Math.min(QUERY_PROMPT_MAX, room - 1);
  if (prRoom >= MIN_QUERY_PART && shouldRecallPrompt(state.prompt, null)) {
    const head = state.prompt.slice(0, prRoom).trim();
    if (head.length >= MIN_QUERY_PART) put('prompt', head);
  }
  if (!used.length) return null;
  const query = collapse(parts.join(' '));
  const terms = subjectTerms(query);
  if (terms.size < WORK_RECALL_MIN_QUERY_TERMS) return null;
  return { query, source: used.join('+'), terms };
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

/**
 * Words that describe the agent's STANCE or PROCESS, not the subject of its work (field E2, 2026-12-10: a 106-char "concession" paragraph, "your
 * explanation is better than mine ...", cleared the floor with two session-history passages whose only similarity was rhetorical, "That's a fair and
 * needed challenge. You're right ..."). They never count as subject terms, whatever text they come from. Checked on the token and on its stem.
 */
const STANCE = new Set((
  'agree agreed concede fair right wrong better worse explanation hypothesis point reply answer question thanks sorry understood noted think believe seems look looks '
  + 'going doing done next first then now will want need start starting continue finish step steps work working thing things something anything '
  + 'mine yours ours myself yourself take takes taking took challenge challenges'   // pronouns and the verbs of the same concession paragraph (the E2 statement named no subject at all)
).split(/\s+/).filter(Boolean));

/** Generic record / metadata words every session-history document and chat transcript carries: never subject matter (a header matched almost any query through them). */
const RECORD_WORDS = new Set('session segment operator agent workspace utc turn harness'.split(' '));

/** Raw-token separators that keep `. _ - /` (they shape identifiers): whitespace, quotes, brackets, shell punctuation. */
const ID_SPLIT = /[\s=,;:()"'`$<>|&{}\[\]*?!#@%+^\\]+/;
/** Dotted abbreviations and interpreter names that look like identifiers and are not subject matter. */
const ID_NOT = /^(?:e\.g|i\.e|a\.m|p\.m|etc|vs|(?:python|pip|node|bash|ruby|perl|php|lua|sha|md|utf|base|x)\d+)$/i;
const ID_MAX = 80;
/** A token that names a thing: contains `_`, an interior `.` or `-`, camelCase, a leading dot (a dotfile), or a digit next to a letter, or is a dotted number (a version). */
function identifierShaped(t: string): boolean {
  if (/^\d+(?:\.\d+)+$/.test(t)) return true;                                   // 4.141.28
  if (!/[A-Za-z]/.test(t)) return false;
  return /_/.test(t) || /[a-z0-9][A-Z]/.test(t) || /[A-Za-z0-9]\.[A-Za-z0-9]/.test(t) || /^\.[A-Za-z0-9]/.test(t) || /[A-Za-z0-9]-[A-Za-z0-9]/.test(t) || (/\d/.test(t) && /[A-Za-z]/.test(t));
}
/** The identifier-shaped tokens of a text, lowercased and whole (`CORTEX_OUTPUT_CAP_TOKENS`, `workRecall.ts`, `mail.py`, `.env`, `4.141.28`); a path contributes its last segment. */
export function identifierTokens(text: string): string[] {
  const out: string[] = [];
  for (const raw of (typeof text === 'string' ? text : '').split(ID_SPLIT)) {
    let t = raw.replace(/^[-~]+/, '').replace(/[.\-_/]+$/, '');                    // flags, a home dir, trailing punctuation
    if (t.length < 3) continue;
    if (t.includes('/')) t = t.split('/').filter(Boolean).pop() ?? '';              // the file name is what names the thing
    if (t.length < 3 || t.length > ID_MAX || ID_NOT.test(t) || !identifierShaped(t)) continue;
    out.push(t.toLowerCase());
  }
  return out;
}

/**
 * The SUBJECT terms of a text: the stemmed tokens (`tokenizeIdentifier` + `stemTerm`) that are >= 4 chars, not numeric, not grammar / tool / shell NOISE
 * and not a STANCE / PROCESS word; plus every identifier-shaped token of the ORIGINAL text whole (a file name, a lever name, a command, a version
 * always counts, whatever its parts look like).
 */
export function subjectTerms(text: string): Set<string> {
  const out = new Set<string>(); const src = typeof text === 'string' ? text.slice(0, MAX_TERM_TEXT) : '';
  for (const w of tokenizeIdentifier(src)) {
    if (w.length < MIN_TERM_CHARS || NOISE.has(w) || STANCE.has(w) || RECORD_WORDS.has(w) || /^\d+$/.test(w) || ID_NOT.test(w)) continue;
    const s = stemTerm(w);
    if (s.length >= 3 && !NOISE.has(s) && !STANCE.has(s) && !RECORD_WORDS.has(s)) out.add(s);
  }
  for (const id of identifierTokens(src)) out.add(id);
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
export interface RefHit { key: string; base: string; label: string; tag: string; file: string; start: number; end: number; score: number; text: string; /** `lesson`: states a caution / failure (see CAUTION_WORDS); `other`: anything else */ kind?: 'lesson' | 'other' }
export interface PendingRefs { hits: RefHit[]; gen: number; at: number; startedCalls: number }

/** The block head when a LESSON is quoted (the usual head, below, when only an `other` passage is). */
const LESSON_HEAD = 'PRIOR LESSON (automatic: a search keyed on your recent tool calls found an earlier lesson or failure on this subject — quoted verbatim; open the cited lines before relying on it, ignore it if it is not about this task):';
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
    const prefixes = pool.map((h) => `- [${h.label === 'history' ? historyLabel(h.file) : h.label === 'commits' ? commitLabel(h.text) : (h.tag || h.label)}] ${h.file}:${h.start}-${h.end} — `);
    const head = pool.some((h) => h.kind === 'lesson') ? LESSON_HEAD : REFS_HEAD;
    const fixed = head.length + prefixes.reduce((n, x) => n + 1 + x.length, 0);
    const per = Math.floor((maxBody - fixed) / pool.length);
    if (per < MIN_REF_PASSAGE) { pool = pool.slice(0, -1); continue; }
    const passages = pool.map((h) => { const raw = isRawLabel(h.label as RecallHit['label']); const q = fitPassage(h.label === 'commits' ? commitPassage(h.text) : h.text, per - (raw ? RAW_QUOTE_PREFIX.length : 0)); return q && raw ? RAW_QUOTE_PREFIX + q : q; });
    const bad = passages.findIndex((x) => !x);
    if (bad >= 0) { pool = pool.filter((_, i) => i !== bad); continue; }
    return { body: `${head}\n${pool.map((_h, i) => `${prefixes[i]}${passages[i]}`).join('\n')}`, shown: pool };
  }
  return { body: '', shown: [] };
}

/** Evidence of a finished reference search: numbers and labels only — never the query or a passage. */
export interface WorkRecallSearchEvent {
  /** `all-boilerplate`: every hit that cleared the floor and the filters was only a header (frontmatter / headings / role markers); `no-rare-terms`: the query has no subject term that is rare among the raw hits, so no hit can pass the agreement gate; `all-filtered`: everything else that cleared the floor was filtered or disagreed */
  outcome: 'queued' | 'no-hits' | 'below-floor' | 'all-boilerplate' | 'no-rare-terms' | 'all-filtered' | 'superseded' | 'error';
  /** which sources built the query, in order, joined with `+`: tools, statement, prompt */
  querySource: string;
  queryChars: number;
  /** subject terms in the query */
  subjectTerms: number;
  /** how many of them are rare among the raw hits (WORK_RECALL_RARE_FRAC; at most half when fewer than WORK_RECALL_RARE_MIN_RAW hits) */
  rareTerms: number;
  /** hits dropped by the agreement gate (too few shared subject terms, or none of them rare) */
  disagreed: number;
  /** hits dropped as boilerplate: a history hit that starts in its document's header block, or fewer than WORK_RECALL_MIN_BODY_CHARS left after the strip */
  boilerplate: number;
  /** lesson hits that passed the gate / other hits that passed theirs (before the one-slot rule) */
  lessons: number;
  others: number;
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
export interface WorkRecallRefsEvent {
  shown: string[]; labels: string[]; scores: number[]; chars: number; sha256: string; waitedCalls: number; /** emitted in the same block as an index reminder */ combined: boolean;
  /**
   * Hits the search KEPT (`work_recall_search.kept`) that this delivery did not quote. `formatWorkRecallRefs` drops a hit when its room is under
   * MIN_REF_PASSAGE chars (the room is what is left of 900 chars, or of 1,400 minus the index reminder in a combined block, after the head and the
   * `[label] path:start-end — ` prefix of every hit: long absolute paths and an index reminder in the same block shrink it) or when its passage cannot be
   * quoted whole (a markdown table row wider than the room); the hits left share the room. kept 2 -> shown 1 is that, not a lost result.
   */
  dropped: number;
  /** per shown passage, in order: `lesson` (states a caution / failure) or `other` */
  kinds: Array<'lesson' | 'other'>;
}

/** `<date>-<harness>-<sid8>-seg0001[p2].md` (a session-history document): the first 8 chars of its session id, else null. */
const historySid8 = (file: string): string | null => { const m = /-([0-9a-f]{8})-seg\d+(?:p\d+)?\.md$/.exec(path.basename(file)); return m ? m[1]! : null; };

const HEADING_LINE = /^\s{0,3}#{1,6}(?:\s.*)?$/;
/** A role / time marker that is not a heading: `20:37 UTC operator`, `**[20:37 UTC] agent:**` (the history docs write theirs as `## hh:mm UTC operator|agent` headings, which the heading rule covers; this is the plain / bold variant). */
const ROLE_MARKER_LINE = /^\s*[*_]{0,2}\[?\d{1,2}:\d{2}(?::\d{2})?(?:\s*UTC)?\]?\s*[-—:]?\s*(?:operator|agent|user|assistant|human)[*_:]*\s*$/i;
const COMMIT_HEAD = /^## [0-9a-f]{7,64} \d{4}-\d\d-\d\d(?: |$)/;
/**
 * What a passage SAYS once its record boilerplate is gone: a leading YAML frontmatter block, every markdown heading line and every role / time
 * marker line are removed (lines otherwise intact, so table rows survive). A commit-message doc is the exception that proves the rule: its `## <hash>
 * <date> <subject>` heading IS the commit, so those lines stay (the label / passage helpers parse them). Subject terms and the quoted passage both come
 * from this text. (A session-history doc starts with frontmatter, a `# <harness> session <id> (<project>) segment N — <date> UTC` title and
 * `## hh:mm UTC operator` markers: all metadata, matching almost any query through generic words.)
 */
export function stripRecordBoilerplate(text: string, label?: RecallHit['label']): string {
  const t = (typeof text === 'string' ? text : '').replace(/^\s*---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '');
  const keep: string[] = [];
  for (const line of t.split(/\r?\n/)) {
    if (label === 'commits' && COMMIT_HEAD.test(line)) { keep.push(line); continue; }
    if (HEADING_LINE.test(line) || ROLE_MARKER_LINE.test(line)) continue;
    keep.push(line);
  }
  return keep.join('\n').trim();
}
/** Chars of body in a stripped passage (a commit's `## <hash> <date>` marker is not body). */
const bodyChars = (stripped: string, label?: RecallHit['label']): number => collapse(label === 'commits' ? stripped.replace(/^## [0-9a-f]{7,64} \d{4}-\d\d-\d\d ?/gm, '') : stripped).length;

/** The frontmatter `type` of a memory file (top level or under `metadata:`), lowercased; '' when none / unreadable. */
function memoryType(file: string): string {
  try {
    const fd = fs.openSync(file, 'r');
    try { const buf = Buffer.alloc(1500); const n = fs.readSync(fd, buf, 0, 1500, 0); const head = buf.toString('utf8', 0, n); if (!head.startsWith('---')) return ''; const end = head.indexOf('\n---', 3); const m = /^\s*type:\s*["']?([A-Za-z-]+)/m.exec(head.slice(3, end > 0 ? end : head.length)); return m ? m[1]!.toLowerCase() : ''; } finally { fs.closeSync(fd); }
  } catch { return ''; }
}
/** LESSON or not (see LESSON_FILE_PREFIXES / CAUTION_WORDS): `body` is the passage after the boilerplate strip. */
export function isLessonHit(h: { label: string; abs: string }, body: string): boolean {
  if (h.label === 'memory' || h.label === 'peer-memory') { if (LESSON_FILE_PREFIXES.some((p) => path.basename(h.abs).startsWith(p)) || memoryType(h.abs) === 'feedback') return true; }
  return CAUTION_RE.test((body ?? '').replace(/\u2019/g, "'"));
}
const TITLE_LINE = /^#\s.*session\s.*segment\s+\d+/;
const ROLE_HEADING = /^##\s+\d{1,2}:\d{2}\s+UTC\s+(?:operator|agent)\b/;
/** 1-based line of the first `## hh:mm UTC operator|agent` heading of a history doc (null when unreadable / none in its first 6 KB). */
function firstRoleLine(file: string): number | null {
  try {
    const fd = fs.openSync(file, 'r');
    try { const buf = Buffer.alloc(6000); const n = fs.readSync(fd, buf, 0, 6000, 0); const ls = buf.toString('utf8', 0, n).split(/\r?\n/); for (let i = 0; i < ls.length; i++) if (ROLE_HEADING.test(ls[i]!)) return i + 1; return null; } finally { fs.closeSync(fd); }
  } catch { return null; }
}
/**
 * A history hit that starts inside the document's HEADER block: its start line is <= the line of the first role / time heading + 1 (frontmatter, title,
 * and the first turn's opening: often a canned boilerplate prompt that would read like a live instruction), or the passage opens with the doc's title
 * line (`# <harness> session <id> ... segment N`) or its frontmatter.
 */
export function isHistoryHeaderHit(h: { abs: string; start: number; text: string }): boolean {
  const first = (h.text ?? '').split(/\r?\n/).find((l) => l.trim()) ?? '';
  if (TITLE_LINE.test(first.trim()) || first.trim() === '---') return true;
  const role = firstRoleLine(h.abs);
  return role !== null && h.start <= role + 1;
}

const isRawLabel = (l: RecallHit['label']): boolean => l === 'history' || l === 'commits';

/**
 * The newest checkpoint of the memory stores, by the DATE in its NAME (`checkpointStamp`, then suffix, then mtime): returns a predicate over a hit's
 * absolute path. The own stores (`<cortex home>/.cortex/memory`, the project's) are compared together, like the index lens; a store outside them
 * (a peer's) is judged on its own directory. Lazy: nothing is read until the first checkpoint-named hit asks. Every fs error answers "not newest".
 */
export function newestCheckpointResolver(env: NodeJS.ProcessEnv, projectDir: string | undefined, io: WorkRecallIO = defaultWorkRecallIO): (abs: string) => boolean {
  const own = (() => { try { return memoryRoots(env, projectDir).map((r) => path.resolve(path.join(r.dir, 'memory'))); } catch { return [] as string[]; } })();
  const newestIn = (dirs: string[]): string | null => {
    let best: { stamp: { date: string; suffix: string }; mtimeMs: number } | null = null; let at: string | null = null;
    for (const dir of dirs) {
      let names: string[] = []; try { names = io.readdir(dir); } catch { continue; }
      for (const n of names) {
        if (!n.endsWith('.md') || isConflictFile(n)) continue;
        const stamp = checkpointStamp(n); if (!stamp) continue;
        const abs = path.join(dir, n); let mtimeMs = 0; try { mtimeMs = io.stat(abs)?.mtimeMs ?? 0; } catch { /* mtime only breaks a tie */ }
        const cand = { stamp, mtimeMs };
        if (!best || compareCheckpoints(cand, best) > 0) { best = cand; at = abs; }
      }
    }
    return at;
  };
  let ownNewest: string | null | undefined; const perDir = new Map<string, string | null>();
  return (abs: string): boolean => {
    try {
      const full = path.resolve(abs); const dir = path.dirname(full); let n: string | null;
      if (own.includes(dir)) { if (ownNewest === undefined) ownNewest = newestIn(own); n = ownNewest; }
      else { if (!perDir.has(dir)) perDir.set(dir, newestIn([dir])); n = perDir.get(dir) ?? null; }
      return n !== null && path.resolve(n) === full;
    } catch { return false; }
  };
}

/**
 * Floor + filters + AGREEMENT GATE over one engine answer; pure apart from the header read of a memory file (isHistoryOnly). Order: the shared floor
 * (`passInjectionFloor`), the filters (injected / shown / being read / retired memory / this session), then the gate:
 *  - subject terms of each candidate's passage vs the QUERY's (`queryTerms`); a hit needs >= WORK_RECALL_MIN_SHARED distinct shared terms (raw-record
 *    labels, history and commits: >= WORK_RECALL_MIN_SHARED_RAW) AND at least one of them RARE. Rare = document frequency over ALL raw hits of this
 *    answer (`hits`): in the hit itself and in at most WORK_RECALL_RARE_FRAC of the raw hits (at most half, min 1, when fewer than
 *    WORK_RECALL_RARE_MIN_RAW). A hit with no text shares nothing and is dropped as disagreed.
 *  - best score first within each class; curated hits fill the WORK_RECALL_REFS slots first, then at most WORK_RECALL_MAX_RAW raw records.
 * A checkpoint-named memory is kept only when `isNewestCheckpoint(abs)` says it is the newest by the date in its name and it is not HISTORY ONLY.
 */
export function selectRefHits(hits: RecallHit[], ctx: {
  env: NodeJS.ProcessEnv; shown: ReadonlySet<string>; ring: readonly string[]; injected: Iterable<string>; sessionId?: string;
  /** the query's subject terms (the reference of the agreement gate) */
  queryTerms: ReadonlySet<string>;
  /** newest checkpoint by the date in its name (default: none, every checkpoint is dropped) */
  isNewestCheckpoint?: (abs: string) => boolean;
}): { passing: number; kept: RefHit[]; disagreed: number; boilerplate: number; /** hits that reached the boilerplate check (floor + filters passed) */ candidates: number; rareTerms: number; /** lesson hits that passed the gate, other hits that passed theirs (before the one-slot rule) */ lessons: number; others: number } {
  const passing = passInjectionFloor(hits, recallMinScore(ctx.env));
  const bodies = new Map<RecallHit, string>(); const terms = new Map<RecallHit, Set<string>>(); const df = new Map<string, number>();
  for (const h of hits) { const b = stripRecordBoilerplate(h.text, h.label); bodies.set(h, b); const t = subjectTerms(b); terms.set(h, t); for (const x of t) df.set(x, (df.get(x) ?? 0) + 1); }
  const rareLimit = hits.length >= WORK_RECALL_RARE_MIN_RAW ? WORK_RECALL_RARE_FRAC * hits.length : Math.max(1, hits.length / 2);
  const isRare = (t: string): boolean => { const d = df.get(t) ?? 0; return d >= 1 && d <= rareLimit; };
  let rareTerms = 0; for (const t of ctx.queryTerms) if (isRare(t)) rareTerms++;
  const injAbs = new Set<string>(); const injBase = new Set<string>();
  try { for (const p of ctx.injected) if (typeof p === 'string' && p) { injAbs.add(path.resolve(p)); injBase.add(path.basename(p)); } } catch { /* advisory */ }
  const sid8 = typeof ctx.sessionId === 'string' && ctx.sessionId.length >= 8 ? ctx.sessionId.slice(0, 8).toLowerCase() : null;
  const ringText = ctx.ring.join('\n');
  const lessonsC: RefHit[] = []; const lessonsR: RefHit[] = []; const othersAll: RefHit[] = []; const files = new Set<string>(); let disagreed = 0; let boilerplate = 0; let candidates = 0;
  for (const h of passing) {
    const base = path.basename(h.abs); const abs = path.resolve(h.abs);
    if (files.has(abs)) continue;
    if (injAbs.has(abs) || injBase.has(base)) continue;                          // the per-prompt recall already put it in front of the agent
    if (ctx.shown.has(h.abs) || ctx.shown.has(abs)) continue;                    // this lens already quoted it
    if (base.length >= 5 && ringText.includes(base)) continue;                   // the agent is reading / editing it right now
    if (h.label === 'history') { const f = historySid8(h.abs); if (sid8 && f && f.toLowerCase() === sid8) continue; }   // this very session
    else if (h.label === 'memory' || h.label === 'peer-memory') {
      if (base === 'MEMORY.md') continue;                                        // the hot index: in context every turn
      if (isCheckpointName(base)) { if (!ctx.isNewestCheckpoint?.(abs) || isHistoryOnly(h.abs)) continue; }   // only the newest checkpoint (by the date in its name) is searchable
      else if (isHistoryOnly(h.abs)) continue;                                   // a retired / history-only memory
    }
    files.add(abs); candidates++;
    // boilerplate: a passage that is only a header says nothing (counted, never quoted). History docs: a hit that STARTS in the header block goes;
    // every other label: fewer than WORK_RECALL_MIN_BODY_CHARS left after the strip.
    const body = bodies.get(h) ?? '';
    if (h.label === 'history' ? (!body.trim() || isHistoryHeaderHit(h)) : bodyChars(body, h.label) < WORK_RECALL_MIN_BODY_CHARS) { boilerplate++; continue; }
    // the agreement gate: a LESSON takes the normal gate; anything else a stricter one (and only when no lesson qualifies)
    const mine = terms.get(h) ?? new Set<string>(); const shared: string[] = []; for (const t of mine) if (ctx.queryTerms.has(t)) shared.push(t);
    const lesson = isLessonHit(h, body); const rawL = isRawLabel(h.label);
    const rare = shared.filter(isRare).length;
    const ok = lesson ? shared.length >= (rawL ? WORK_RECALL_MIN_SHARED_RAW : WORK_RECALL_MIN_SHARED) && rare >= 1
      : shared.length >= WORK_RECALL_OTHER_MIN_SHARED && rare >= WORK_RECALL_OTHER_MIN_RARE;
    if (!ok) { disagreed++; continue; }
    const rh: RefHit = { key: h.abs, base, label: h.label, tag: h.tag ?? '', file: h.file, start: h.start, end: h.end, score: h.score, text: body, kind: lesson ? 'lesson' : 'other' };
    if (lesson) (rawL ? lessonsR : lessonsC).push(rh); else othersAll.push(rh);
  }
  const lessons = lessonsC.length + lessonsR.length; const others = othersAll.length;
  // lessons first (curated, then at most WORK_RECALL_MAX_RAW raw record, best score first); other passages only when no lesson qualified, at most one
  const kept = lessons
    ? [...lessonsC.slice(0, WORK_RECALL_REFS), ...lessonsR.slice(0, Math.min(WORK_RECALL_MAX_RAW, Math.max(0, WORK_RECALL_REFS - lessonsC.length)))].slice(0, WORK_RECALL_REFS)
    : othersAll.slice(0, 1);
  return { passing: passing.length, kept, disagreed, boilerplate, candidates, rareTerms, lessons, others };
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
  /** the reference search (default: the per-prompt recall engine, with the staged checkpoint corpus included). Tests inject a fake; it must not be a model call. */
  search?: (query: string, opts: { includeCheckpoints: boolean }) => Promise<RecallResult>;
  onFire?: (e: WorkRecallReminderEvent) => void;
  onPass?: (r: WorkRecallPassReport) => void;
  onSearch?: (e: WorkRecallSearchEvent) => void;
  onRefs?: (e: WorkRecallRefsEvent) => void;
}

/** Start the ONE background reference search (never awaited; every error swallowed; single-flight). */
function startRefSearch<R extends { content: string; metadata?: any }>(a: ApplyWorkRecallArgs<R>, env: NodeJS.ProcessEnv, now: number): void {
  const st = a.state;
  if (st.searchStartedAt !== null && now - st.searchStartedAt < SEARCH_STALE_MS) return;           // single-flight
  const q = buildSearchQuery(st);
  // Nothing qualifies (no tool-call snippets, no statement naming subject terms, no typed prompt) or the query holds fewer subject terms than a hit must
  // share: no search and no event. A content-free query ("ok go ahead", `ls`, `git status`) used to score 0.72 / 0.68 against unrelated memory; the
  // agreement gate on the hits is the second line of defence.
  if (!q) return;
  const token = ++st.searchToken; const gen = st.generation; const startedCalls = st.calls; st.searchStartedAt = now;
  const t0 = Date.now();
  const emit = (e: { outcome: WorkRecallSearchEvent['outcome']; mode: WorkRecallSearchEvent['mode']; hits: number; kept: number; topScore: number; disagreed?: number; boilerplate?: number; lessons?: number; others?: number; rareTerms?: number }): void => {
    try { a.onSearch?.({ ...e, disagreed: e.disagreed ?? 0, boilerplate: e.boilerplate ?? 0, lessons: e.lessons ?? 0, others: e.others ?? 0, rareTerms: e.rareTerms ?? 0, querySource: q.source, queryChars: q.query.length, subjectTerms: q.terms.size, ms: Date.now() - t0 }); } catch { /* observability only */ }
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
      const sel = selectRefHits(raw, { env, shown: st.shown, ring: st.ring, injected, sessionId, queryTerms: q.terms, isNewestCheckpoint: newestCheckpointResolver(env, a.projectDir, a.io ?? defaultWorkRecallIO) });
      const ev = { mode, hits: raw.length, topScore: top, disagreed: sel.disagreed, boilerplate: sel.boilerplate, lessons: sel.lessons, others: sel.others, rareTerms: sel.rareTerms };
      if (!sel.passing) { emit({ outcome: 'below-floor', kept: 0, ...ev }); return; }
      if (sel.boilerplate > 0 && sel.boilerplate === sel.candidates) { emit({ outcome: 'all-boilerplate', kept: 0, ...ev }); return; }
      if (sel.rareTerms === 0) { emit({ outcome: 'no-rare-terms', kept: 0, ...ev }); return; }
      if (!sel.kept.length) { emit({ outcome: 'all-filtered', kept: 0, ...ev }); return; }
      st.pendingRefs = { hits: sel.kept, gen, at: (a.now ?? Date.now)(), startedCalls };
      emit({ outcome: 'queued', kept: sel.kept.length, ...ev });
    } catch { /* advisory */ }
  };
  try {
    const run = a.search ?? ((query: string, o: { includeCheckpoints: boolean }) => recallQueryDetailed(query, { env, projectDir: a.projectDir, includeCheckpoints: o.includeCheckpoints }));
    Promise.resolve(run(q.query, { includeCheckpoints: true })).then((r) => settle(r ?? null), () => settle(null));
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
    let refs: { body: string; shown: RefHit[]; waited: number; dropped: number } | null = null;
    const pend = st.pendingRefs;
    if (pend) {
      if (pend.gen !== st.generation || now - pend.at > PENDING_TTL_MS || (!idx && st.injections >= workRecallSessionMax(env))) st.pendingRefs = null;
      else {
        const room = idx ? Math.min(MAX_REFS_CHARS, MAX_COMBINED_CHARS - idx.text.length - 1) : MAX_REFS_CHARS - OPEN.length - CLOSE.length;
        const f = formatWorkRecallRefs(pend.hits, room);
        st.pendingRefs = null;
        if (f.shown.length) refs = { body: f.body, shown: f.shown, waited: Math.max(0, st.calls - pend.startedCalls), dropped: Math.max(0, pend.hits.length - f.shown.length) };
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
      try { a.onRefs?.({ shown: refs.shown.map((h) => h.base), labels: refs.shown.map((h) => h.label), scores: refs.shown.map((h) => Math.round(h.score * 100) / 100), chars: text.length, sha256: reminderHash(text), waitedCalls: refs.waited, combined: !!idx, dropped: refs.dropped, kinds: refs.shown.map((h) => h.kind ?? 'other') }); } catch { /* observability only */ }
    }
    return { ...a.result, content: text + a.result.content };
  } catch { return a.result; }
}
