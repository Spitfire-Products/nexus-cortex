/**
 * Session-record search engine for SearchConversationHistory.
 *
 * Why this exists (field reports, harness 4.141.16-19): the old tool matched the WHOLE query as one substring, so a natural question
 * ("did we already decide who restarts the TUI after a release?") matched nothing but the tool call that carried it - the agent got its own
 * call echoed back while the decision, worded differently, sat in the same file.
 *
 * Rules (all pure, dependency-free):
 *  - The in-flight turn is never a result: every record from the user message that started the current turn onward, and any
 *    SearchConversationHistory tool_use / tool_result anywhere, is excluded.
 *  - Ranking is term-based: stop words dropped, light stemming (restart/restarts/restarted), BM25 over the session records, so rarer terms weigh
 *    more; multi-term coverage beats one repeated term; recency only breaks ties.
 *  - User text and assistant text outrank tool traffic (tool_use inputs and tool_result bodies stay searchable at a lower weight). Thinking /
 *    reasoning blocks are never read.
 *  - Each hit returns role, timestamp, record index, session id and an excerpt built from the best-matching sentences (not the first N chars).
 *  - A compaction only drops messages from memory; the file keeps the whole transcript, so everything before a boundary stays searchable.
 */
import * as fs from 'fs/promises';
import * as path from 'path';

export interface HistoryHit {
  sessionId: string;
  /** 1-based record number in the session file (kept for the old `turnNumber` contract). */
  turnNumber: number;
  /** 0-based record index in the session file. */
  recordIndex: number;
  /** Ordinal of the user turn this record belongs to (the Nth real user message, 1-based; 0 before the first). */
  userTurn: number;
  role: 'user' | 'assistant' | 'tool_use' | 'tool_result' | 'system';
  timestamp: Date;
  /** Focused excerpt around the best-matching sentences. */
  preview: string;
  /** 0-100, relative to the best hit and its term coverage. */
  relevanceScore: number;
  isCompacted: boolean;
  compactionId?: string;
  messageId?: string;
}

export interface HistorySource {
  sessionId: string;
  messages: any[];
}

export interface HistorySearchOptions {
  maxResults?: number;
  timeRange?: { start: Date; end: Date };
  /** Session whose in-flight turn must be excluded. */
  currentSessionId?: string;
  /** false = leave out the compaction resume reminders (summaries of what the transcript already holds). */
  includeCompacted?: boolean;
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------------------------------------------------------------------

const STOP = new Set((
  'a about above after again against all also am an and any are as at be because been before being below between both but by can could did do does ' +
  'doing down during each either else ever few for from further had has have having he her here hers him his how i if in into is it its itself just ' +
  'like me more most my no nor not now of off on once only or other our ours out over own same she should so some such than that the their theirs them ' +
  'then there these they this those through to too under until up us very was we were what when where which while who whom why will with would you ' +
  'your yours already still yet please tell remind anyone someone something anything whether said say says earlier previously ago'
).split(' '));

/** Light stemmer: plural / -ed / -ing / silent e, so restart, restarts, restarted, restarting all give "restart". Deliberately not Porter. */
export function stemTerm(w: string): string {
  if (w.length <= 3 || /^\d/.test(w)) return w;
  if (w.endsWith('ies') && w.length > 4) w = w.slice(0, -3) + 'y';
  else if (w.endsWith('sses')) w = w.slice(0, -2);
  else if (w.endsWith('ing') && w.length > 5) w = undouble(w.slice(0, -3));
  else if (w.endsWith('ed') && w.length > 4) w = undouble(w.slice(0, -2));
  else if (w.endsWith('s') && w.length > 3 && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
  if (w.length > 4 && w.endsWith('e')) w = w.slice(0, -1);
  return w;
}
function undouble(w: string): string {
  return w.length > 3 && w[w.length - 1] === w[w.length - 2] && !/[sl]$/.test(w) ? w.slice(0, -1) : w;
}

const TOKEN_RE = /[\p{L}\p{N}]+/gu;

/** token -> stem, or '' when the token is dropped (stop word / length). Bounded: vocabularies of session text are small, junk tokens are not cached past the cap. */
const TOKEN_MEMO = new Map<string, string>();
const TOKEN_MEMO_CAP = 200_000;

export function tokenizeHistoryText(text: string): string[] {
  const out: string[] = [];
  const m = text.toLowerCase().match(TOKEN_RE);
  if (!m) return out;
  for (const raw of m) {
    let t = TOKEN_MEMO.get(raw);
    if (t === undefined) {
      t = raw.length < 2 || raw.length > 40 || STOP.has(raw) ? '' : stemTerm(raw);
      if (TOKEN_MEMO.size < TOKEN_MEMO_CAP) TOKEN_MEMO.set(raw, t);
    }
    if (t) out.push(t);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Record -> documents
// ---------------------------------------------------------------------------------------------------------------------------------------

type Channel = 'text' | 'tool';
interface Doc {
  src: number;              // index into sources
  recordIndex: number;
  userTurn: number;
  role: HistoryHit['role'];
  channel: Channel;
  weight: number;
  text: string;
  ts: number;
  tf: Map<string, number>;
  len: number;
  uuid?: string;
  reminder: boolean;
}

const MAX_TEXT_CHARS = 60_000;
const MAX_TOOL_CHARS = 6_000;
/** A bare question states no decision; it only repeats the asker's words. */
const W_QUESTION = 0.5;
const W_USER = 1.1, W_ASSISTANT = 1.0, W_TOOL = 0.2, W_REMINDER = 0.6;

const isSearchTool = (name: unknown): boolean => typeof name === 'string' && name.replace(/[_\-\s]/g, '').toLowerCase() === 'searchconversationhistory';

function stringLeaves(v: any, out: string[], depth = 0): void {
  if (v == null || depth > 6) return;
  if (typeof v === 'string') { out.push(v); return; }
  if (Array.isArray(v)) { for (const x of v) stringLeaves(x, out, depth + 1); return; }
  if (typeof v === 'object') {
    if (v.type === 'thinking' || v.type === 'redacted_thinking') return;
    for (const k of Object.keys(v)) {
      if (k === 'signature' || k === 'thinking' || k === 'reasoning') continue;
      stringLeaves(v[k], out, depth + 1);
    }
  }
}

const REMINDER_TAG = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
/** Harness-injected lines inside a user record are not something the user said. */
function cleanUserText(t: string): string {
  if (t.indexOf('<system-reminder>') >= 0) t = t.replace(REMINDER_TAG, ' ');
  if (/^\s*(RECALL|HISTORY|TRIPWIRE) \(automatic/.test(t)) return '';
  return t.trim();
}

interface Parts { text: string[]; tool: string[]; toolUseIds: Array<{ id: string; name: string }>; resultIds: string[]; hasText: boolean; hasToolResult: boolean; hasSearchUse: boolean; }

function partsOf(m: any): Parts {
  const p: Parts = { text: [], tool: [], toolUseIds: [], resultIds: [], hasText: false, hasToolResult: false, hasSearchUse: false };
  const role = m?.message?.role ?? m?.role ?? m?.type;
  const isUser = role === 'user';
  const content = m?.message?.content ?? m?.content;
  const addText = (s: string) => { const c = isUser ? cleanUserText(s) : s.trim(); if (c) { p.text.push(c); p.hasText = true; } };
  if (typeof content === 'string') addText(content);
  else if (Array.isArray(content)) {
    for (const b of content) {
      if (typeof b === 'string') { addText(b); continue; }
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && typeof b.text === 'string') addText(b.text);
      else if (b.type === 'tool_use') {
        p.toolUseIds.push({ id: String(b.id ?? ''), name: String(b.name ?? '') });
        if (isSearchTool(b.name)) { p.hasSearchUse = true; continue; }
        const s: string[] = [String(b.name ?? '')]; stringLeaves(b.input, s); p.tool.push(s.join(' '));
      } else if (b.type === 'tool_result') {
        p.hasToolResult = true; p.resultIds.push(String(b.tool_use_id ?? ''));
        if (isSearchTool(b.tool_name)) { p.hasSearchUse = true; continue; }
        const s: string[] = []; stringLeaves(b.content, s); p.tool.push(s.join(' '));
      }
      // thinking / redacted_thinking / images: never read
    }
  }
  // Flat fixtures (role/content/tool_use/tool_result at top level)
  if (m && !m.message) {
    if (Array.isArray(m.tool_use)) for (const u of m.tool_use) { if (isSearchTool(u?.name)) { p.hasSearchUse = true; continue; } const s = [String(u?.name ?? '')]; stringLeaves(u?.input, s); p.tool.push(s.join(' ')); }
    if (m.tool_result != null) { p.hasToolResult = true; const s: string[] = []; stringLeaves(m.tool_result, s); p.tool.push(s.join(' ')); }
  }
  return p;
}

const tsOf = (m: any): number => { const t = Date.parse(m?.timestamp ?? m?.compactMetadata?.timestamp ?? ''); return Number.isFinite(t) ? t : 0; };

function roleOf(m: any): 'user' | 'assistant' | 'system' | 'tool' | null {
  const t = m?.type;
  if (t === 'system' || t === 'file-history-snapshot' || m?.role === 'system') return null; // boundaries / snapshots are bookkeeping, not conversation
  const r = m?.message?.role ?? m?.role ?? t;
  if (r === 'user' || r === 'assistant') return r;
  if (r === 'tool' || t === 'tool_result' || t === 'tool_use') return 'tool';
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------------------------------------------------------------------

export function searchHistory(sources: HistorySource[], query: string, opts: HistorySearchOptions = {}): HistoryHit[] {
  const qTerms = [...new Set(tokenizeHistoryText(query))];
  const maxResults = Math.max(1, opts.maxResults ?? 10);
  if (qTerms.length === 0) return [];
  const qSet = new Set(qTerms);
  const docs: Doc[] = [];
  const df = new Map<string, number>();

  sources.forEach((src, si) => {
    const msgs = src.messages;
    // tool_use ids of the search tool itself, and compaction reminder ids
    const searchIds = new Set<string>();
    const reminderIds = new Set<string>();
    const parts: Array<Parts | null> = new Array(msgs.length);
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m?.type === 'system' && m?.subtype === 'compact_boundary' && typeof m?.cortexCompaction?.reminderId === 'string') reminderIds.add(m.cortexCompaction.reminderId);
      if (roleOf(m) == null) { parts[i] = null; continue; }
      const p = partsOf(m); parts[i] = p;
      for (const u of p.toolUseIds) if (isSearchTool(u.name)) searchIds.add(u.id);
    }
    // In-flight turn start: the latest real user message of the current session (injected reminders carry no user text, so they never count). Earlier
    // user messages - even queued right before it with no reply between - are history and stay searchable.
    let turnStart = Infinity;
    if (opts.currentSessionId && src.sessionId === opts.currentSessionId) {
      let last = -1;
      for (let i = msgs.length - 1; i >= 0; i--) {
        const p = parts[i]; if (p && roleOf(msgs[i]) === 'user' && p.hasText && !p.hasToolResult) { last = i; break; }
      }
      if (last >= 0) turnStart = last;
    }

    let userTurn = 0;
    for (let i = 0; i < msgs.length; i++) {
      const p = parts[i]; if (!p) continue;
      const m = msgs[i];
      const r = roleOf(m)!;
      const isReminder = reminderIds.has(m?.uuid) || m?.isCompactSummary === true;
      if (r === 'user' && p.hasText && !p.hasToolResult && !isReminder) userTurn++;
      if (i >= turnStart) continue;                 // the in-flight turn (the question, its tool calls and echoes)
      if (opts.timeRange) { const t = tsOf(m); if (t < opts.timeRange.start.getTime() || t > opts.timeRange.end.getTime()) continue; }
      if (isReminder && opts.includeCompacted === false) continue;
      // tool_result blocks that answer a search call are echoes of it
      let echo = p.hasSearchUse;
      if (!echo && p.resultIds.length) for (const id of p.resultIds) if (searchIds.has(id)) { echo = true; break; }
      if (echo && !p.text.length) continue;
      const push = (text: string, channel: Channel, role: HistoryHit['role'], weight: number) => {
        const cap = channel === 'text' ? MAX_TEXT_CHARS : MAX_TOOL_CHARS;
        if (text.length > cap) text = channel === 'tool' ? text.slice(0, cap / 2) + '\n' + text.slice(-cap / 2) : text.slice(0, cap); // tool output: head + tail carry the signal
        const toks = tokenizeHistoryText(text); if (toks.length === 0) return;
        const tf = new Map<string, number>();
        for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
        for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
        docs.push({ src: si, recordIndex: i, userTurn, role, channel, weight, text, ts: tsOf(m), tf, len: toks.length, uuid: m?.uuid ?? m?.id, reminder: isReminder });
      };
      if (p.text.length) {
        const joined = p.text.join('\n');
        const bareQuestion = r === 'user' && joined.length < 400 && /\?\s*$/.test(joined);
        push(joined, 'text', r === 'assistant' ? 'assistant' : 'user', isReminder ? W_REMINDER : r === 'assistant' ? W_ASSISTANT : bareQuestion ? W_QUESTION : W_USER);
      }
      if (p.tool.length && !echo) push(p.tool.join('\n'), 'tool', p.hasToolResult ? 'tool_result' : 'tool_use', W_TOOL);
    }
  });

  const N = docs.length;
  if (N === 0) return [];
  let totalLen = 0; for (const d of docs) totalLen += d.len;
  const avg = totalLen / N || 1;
  const idf = new Map<string, number>();
  let idfSum = 0;
  for (const t of qTerms) { const n = df.get(t) ?? 0; const v = Math.log(1 + (N - n + 0.5) / (n + 0.5)); idf.set(t, v); idfSum += v; }
  const k1 = 1.2, b = 0.75;

  let tmin = Infinity, tmax = -Infinity;
  for (const d of docs) { if (d.ts < tmin) tmin = d.ts; if (d.ts > tmax) tmax = d.ts; }
  const span = tmax - tmin;

  interface Scored { d: Doc; score: number; matched: number; cov: number }
  const scored: Scored[] = [];
  for (const d of docs) {
    let bm = 0, matched = 0, covIdf = 0;
    for (const t of qTerms) {
      const f = d.tf.get(t); if (!f) continue;
      matched++; const w = idf.get(t)!; covIdf += w;
      bm += w * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.len / avg));
    }
    if (matched === 0) continue;
    const cov = idfSum > 0 ? covIdf / idfSum : matched / qTerms.length;
    const recency = span > 0 ? (d.ts - tmin) / span : 0;
    scored.push({ d, matched, cov, score: bm * d.weight * cov * cov * (1 + 0.01 * recency) });
  }
  if (scored.length === 0) return [];

  // A question with several terms needs a record that holds at least two of them; fall back to single-term records only when nothing does.
  const need = Math.min(2, qTerms.length);
  let pool = scored.filter((s) => s.matched >= need);
  if (pool.length === 0) pool = scored;
  pool.sort((a, c) => c.score - a.score || c.d.ts - a.d.ts);

  // One hit per record (text channel and tool channel of the same record collapse to the better one).
  // Recurring identical messages (scheduled prompts, repeated reminders) would fill the list: keep the best-ranked (newest on a tie) copy only.
  const seen = new Set<string>();
  const seenText = new Set<string>();
  const top: Scored[] = [];
  for (const s of pool) {
    const key = `${s.d.src}:${s.d.recordIndex}`;
    const tkey = `${s.d.role}|${s.d.text.length}|${s.d.text.slice(0, 200)}`;
    if (seen.has(key) || seenText.has(tkey)) continue; seen.add(key); seenText.add(tkey); top.push(s);
    if (top.length >= maxResults) break;
  }
  const best = top[0]!;
  return top.map((s) => {
    const src = sources[s.d.src]!;
    return {
      sessionId: src.sessionId,
      turnNumber: s.d.recordIndex + 1,
      recordIndex: s.d.recordIndex,
      userTurn: s.d.userTurn,
      role: s.d.role,
      timestamp: new Date(s.d.ts),
      preview: historyExcerpt(s.d.text, qSet, idf),
      relevanceScore: Math.max(1, Math.min(100, Math.round(100 * (s.score / best.score) * best.cov))),
      isCompacted: false,
      messageId: s.d.uuid,
    } as HistoryHit;
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Excerpt: best-matching sentences, not the first N chars
// ---------------------------------------------------------------------------------------------------------------------------------------

const EXCERPT_MAX = 360;

export function historyExcerpt(text: string, qSet: Set<string>, idf?: Map<string, number>): string {
  const flat = text.replace(/[ \t]+/g, ' ');
  if (flat.length <= EXCERPT_MAX) return flat.replace(/\s*\n\s*/g, ' ').trim();
  // split into sentence-like units with their offsets
  const units: Array<{ s: number; e: number; score: number }> = [];
  const re = /[^.!?\n]+(?:[.!?]+(?=\s|$)|\n|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(flat)) !== null) {
    if (m[0].length === 0) { re.lastIndex++; continue; }
    const toks = new Set(tokenizeHistoryText(m[0]));
    let sc = 0; for (const t of toks) if (qSet.has(t)) sc += idf?.get(t) ?? 1;
    units.push({ s: m.index, e: m.index + m[0].length, score: sc });
    if (units.length > 4000) break;
  }
  let bi = -1, bs = 0;
  units.forEach((u, i) => { if (u.score > bs) { bs = u.score; bi = i; } });
  if (bi < 0) return flat.slice(0, EXCERPT_MAX).replace(/\s*\n\s*/g, ' ').trim() + '...';
  let s = units[bi]!.s, e = units[bi]!.e;
  // grow with the better-scoring neighbour while it fits
  let lo = bi, hi = bi;
  for (let guard = 0; guard < 4; guard++) {
    const prev = units[lo - 1], next = units[hi + 1];
    const pFits = !!prev && e - prev.s <= EXCERPT_MAX, nFits = !!next && next.e - s <= EXCERPT_MAX;
    if (pFits && (!nFits || prev!.score >= next!.score)) { s = prev!.s; lo--; }
    else if (nFits) { e = next!.e; hi++; }
    else break;
  }
  if (e - s > EXCERPT_MAX) {
    // one long sentence: window around the densest query-term region
    const low = flat.toLowerCase(); let at = -1;
    for (const t of qSet) { const i = low.indexOf(t.slice(0, Math.max(4, t.length - 2)), s); if (i >= s && i < e && (at < 0 || i < at)) at = i; }
    const c = at >= 0 ? at : s;
    s = Math.max(s, c - EXCERPT_MAX / 3); e = Math.min(flat.length, s + EXCERPT_MAX);
  }
  let out = flat.slice(s, e).replace(/\s*\n\s*/g, ' ').trim();
  if (s > 0) out = '...' + out;
  if (e < flat.length) out += '...';
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// Session store scan (bounded)
// ---------------------------------------------------------------------------------------------------------------------------------------

export interface ScanLimits { maxFiles: number; maxBytes: number }
export const DEFAULT_SCAN_LIMITS: ScanLimits = { maxFiles: 200, maxBytes: 96 * 1024 * 1024 };

export interface ScanResult { sources: HistorySource[]; filesScanned: number; bytesScanned: number; truncated: boolean }

/** Parse a JSONL session file; a torn line is skipped, never fatal. */
export function parseSessionJsonl(content: string): any[] {
  const out: any[] = [];
  let pos = 0;
  while (pos < content.length) {
    let nl = content.indexOf('\n', pos); if (nl < 0) nl = content.length;
    if (nl > pos) { const line = content.slice(pos, nl); if (line.trim()) { try { out.push(JSON.parse(line)); } catch { /* torn line */ } } }
    pos = nl + 1;
  }
  return out;
}

/**
 * Load sessions for a search. `scope`: 'current' | 'all' | explicit ids. The current session always comes first and is always scanned; the rest
 * are taken newest-first until maxFiles / maxBytes are hit (`truncated` says so). Files are listed with stat only - nothing is parsed twice.
 */
export async function scanSessionStore(
  storageDir: string,
  currentSessionId: string,
  scope: 'current' | 'all' | string[] = 'all',
  limits: Partial<ScanLimits> = {},
): Promise<ScanResult> {
  const lim = { ...DEFAULT_SCAN_LIMITS, ...limits };
  const res: ScanResult = { sources: [], filesScanned: 0, bytesScanned: 0, truncated: false };
  let ids: Array<{ id: string; mtime: number; size: number }> = [];
  const statOf = async (id: string) => { try { const st = await fs.stat(path.join(storageDir, `${id}.jsonl`)); return { id, mtime: st.mtimeMs, size: st.size }; } catch { return null; } };
  if (scope === 'current') { const s = await statOf(currentSessionId); if (s) ids = [s]; }
  else if (Array.isArray(scope)) { for (const id of scope.slice(0, lim.maxFiles)) { const s = await statOf(String(id).replace(/[\\/]/g, '')); if (s) ids.push(s); } }
  else {
    let entries: string[] = [];
    try { entries = (await fs.readdir(storageDir)).filter((n) => n.endsWith('.jsonl')); } catch { entries = []; }
    const stats = await Promise.all(entries.map((n) => statOf(n.slice(0, -'.jsonl'.length))));
    ids = stats.filter((x): x is NonNullable<typeof x> => !!x).sort((a, b) => b.mtime - a.mtime);
    const cur = ids.findIndex((x) => x.id === currentSessionId);
    if (cur > 0) ids.unshift(ids.splice(cur, 1)[0]!);
  }
  for (const f of ids) {
    const isCurrent = f.id === currentSessionId;
    if (!isCurrent && (res.filesScanned >= lim.maxFiles || res.bytesScanned + f.size > lim.maxBytes)) { res.truncated = true; continue; }
    try {
      const content = await fs.readFile(path.join(storageDir, `${f.id}.jsonl`), 'utf-8');
      res.sources.push({ sessionId: f.id, messages: parseSessionJsonl(content) });
      res.filesScanned++; res.bytesScanned += f.size;
    } catch { /* unreadable session: skip */ }
  }
  return res;
}
