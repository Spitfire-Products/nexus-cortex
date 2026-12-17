/**
 * Prompt history (shared by every TUI): what a person sent, kept across restarts, and the incremental Ctrl+R search over it.
 *
 * The file: `<cortex home>/.cortex/prompt-history.jsonl`, one JSON line per sent prompt `{"t":<ms>,"text":"..."}`, newest LAST, at most 1000 entries,
 * owner-only (0600). Only what a person typed and sent is written: a scheduled or injected prompt never reaches `recordPrompt`; a prompt longer than
 * 4,000 characters (a pasted file expands to that, the box only shows `[Pasted text #1 +200 lines]`) stays in this session's list but is not written; `/exit` and `/quit` are not kept;
 * a prompt that matches the harness's secret patterns is written MASKED (the same scrub the recall / commit documents use + the log redaction of vault
 * and environment secrets). `CORTEX_TUI_HISTORY=off` writes and reads nothing (the history is then this session's only).
 *
 * The search is the bash / readline form: `(reverse-i-search)\`term': match`. Typing narrows, Ctrl+R again goes to the next older match, Enter
 * accepts the match into the box (it is NOT sent), Esc puts back what was typed before. Pure functions + a small reducer; both TUIs draw it.
 *
 * @module commands/promptHistory
 */
import * as fs from 'fs';
import * as path from 'path';
import { cortexUserConfigDir } from '../utils/cortexHome.js';
import { scrubCommitText } from '../recall/commitDocs.js';
import { redactLogText } from '../config/logRedaction.js';

export const HISTORY_MAX_ENTRIES = 1000;
export const HISTORY_MAX_CHARS = 4000;
export const HISTORY_LEVER = 'CORTEX_TUI_HISTORY';
export const HISTORY_FILE = 'prompt-history.jsonl';

/** `CORTEX_TUI_HISTORY=off|false|0|no` turns the file off (default on). */
export function historyFileEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(off|false|0|no)$/i.test(String(env[HISTORY_LEVER] ?? '').trim());
}

export function historyFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(cortexUserConfigDir(env), HISTORY_FILE);
}

/** The harness's own masking: vault + environment secret values and credential headers (logRedaction), then the token-shape scrub (recall/commitDocs). */
export function maskPromptForHistory(text: string, env: NodeJS.ProcessEnv = process.env): string {
  try { return scrubCommitText(redactLogText(text, env)); } catch { return text; }
}

/** `/exit`, `/quit`: typed to leave, never worth recalling (they would be the first thing Up shows after every restart). Not kept in the list or the file. */
export function isExitCommand(text: string): boolean { return /^\/(exit|quit)\s*$/i.test(text.trim()); }

/** The entries of a history file (bad lines are dropped), oldest first. */
export function parseHistory(raw: string): string[] {
  const out: string[] = [];
  for (const line of String(raw ?? '').split('\n')) {
    if (!line.trim()) continue;
    try { const j = JSON.parse(line) as { text?: unknown }; if (typeof j?.text === 'string' && j.text.trim()) out.push(j.text); } catch { /* a torn or foreign line */ }
  }
  return out;
}

/** `text` added as the newest entry: blank texts are ignored, an entry equal to the newest is not added again, the list is cut to `max` (oldest go). */
export function pushHistory(list: readonly string[], text: string, max: number = HISTORY_MAX_ENTRIES): string[] {
  if (!text.trim() || isExitCommand(text)) return list.slice(-max);
  if (list.length && list[list.length - 1] === text) return list.slice(-max);
  const next = [...list, text];
  return next.length > max ? next.slice(next.length - max) : next;
}

/** The line written for one prompt, or null when it is not written (blank, or longer than the cap). The text is masked first. */
export function historyLine(text: string, nowMs: number, mask: (t: string) => string = maskPromptForHistory): string | null {
  if (!text.trim() || isExitCommand(text) || text.length > HISTORY_MAX_CHARS) return null;
  return JSON.stringify({ t: nowMs, text: mask(text) }) + '\n';
}

/** Read the file (the newest 1000 entries). An over-long file is rewritten trimmed. Never throws; [] when off, missing or unreadable. */
export function loadPromptHistory(env: NodeJS.ProcessEnv = process.env): string[] {
  if (!historyFileEnabled(env)) return [];
  const file = historyFilePath(env);
  try {
    const all = parseHistory(fs.readFileSync(file, 'utf8'));
    const list = all.length > HISTORY_MAX_ENTRIES ? all.slice(all.length - HISTORY_MAX_ENTRIES) : all;
    if (all.length > HISTORY_MAX_ENTRIES) {
      try {
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, list.map((t) => JSON.stringify({ t: 0, text: t }) + '\n').join(''), { mode: 0o600 });
        fs.renameSync(tmp, file);
      } catch { /* the in-memory list is already trimmed */ }
    }
    return list;
  } catch { return []; }
}

/** Append one prompt to the file (0600). Returns whether a line was written. Never throws. */
export function appendPromptHistory(text: string, env: NodeJS.ProcessEnv = process.env, nowMs: number = Date.now()): boolean {
  if (!historyFileEnabled(env)) return false;
  const line = historyLine(text, nowMs, (t) => maskPromptForHistory(t, env));
  if (!line) return false;
  try {
    const file = historyFilePath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fd = fs.openSync(file, 'a', 0o600);
    try { fs.fchmodSync(fd, 0o600); fs.writeSync(fd, line); } finally { fs.closeSync(fd); }
    return true;
  } catch { return false; }
}

/** What a TUI calls when a PERSON sends a prompt: the list with it added (adjacent duplicates dropped) and, when it is new, the file line written. */
export function recordPrompt(list: readonly string[], text: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!text.trim() || isExitCommand(text)) return list.slice();
  if (list.length && list[list.length - 1] === text) return list.slice();
  appendPromptHistory(text, env);
  return pushHistory(list, text);
}

// ── Ctrl+R: incremental reverse search ───────────────────────────────────────────────────────────────────────────────────────────────

/** Matches of `query` in `list`, newest first, each distinct text once. Case-insensitive substring; an empty query matches everything. */
export function searchPromptHistory(list: readonly string[], query: string): string[] {
  const q = query.toLowerCase();
  const seen = new Set<string>(); const out: string[] = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const t = list[i]!;
    if (seen.has(t)) continue;
    if (q && !t.toLowerCase().includes(q)) continue;
    seen.add(t); out.push(t);
  }
  return out;
}

export interface ReverseSearch {
  list: readonly string[];
  /** What was in the box when Ctrl+R was pressed: Esc puts it back. */
  draft: string;
  query: string;
  matches: string[];
  /** Which match is shown (0 = newest). */
  pos: number;
}

export function reverseSearchOpen(list: readonly string[], draft: string): ReverseSearch {
  return { list, draft, query: '', matches: searchPromptHistory(list, ''), pos: 0 };
}
export function reverseSearchType(s: ReverseSearch, text: string): ReverseSearch {
  const query = s.query + text; return { ...s, query, matches: searchPromptHistory(s.list, query), pos: 0 };
}
export function reverseSearchBackspace(s: ReverseSearch): ReverseSearch {
  const query = [...s.query].slice(0, -1).join(''); return { ...s, query, matches: searchPromptHistory(s.list, query), pos: 0 };
}
/** Ctrl+R again: the next older match (stays on the oldest one). */
export function reverseSearchOlder(s: ReverseSearch): ReverseSearch {
  return s.pos + 1 < s.matches.length ? { ...s, pos: s.pos + 1 } : s;
}
/** The match shown now, or null when nothing matches. */
export function reverseSearchCurrent(s: ReverseSearch): string | null {
  return s.matches[s.pos] ?? null;
}
/** The one line under the box. The match is flattened to one row and cut to `width` cells (by characters). */
export function reverseSearchLabel(s: ReverseSearch, width: number = 80): string {
  const cur = reverseSearchCurrent(s);
  const head = cur === null && s.query ? `(failed reverse-i-search)\`${s.query}': ` : `(reverse-i-search)\`${s.query}': `;
  const tail = cur === null ? '' : cur.replace(/\s*\n\s*/g, ' ⏎ ');
  const full = head + tail;
  const chars = [...full];
  return chars.length <= width ? full : chars.slice(0, Math.max(1, width - 1)).join('') + '…';
}
