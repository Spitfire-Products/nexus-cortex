/**
 * sessionListing — the `/continue` list, decided once for every TUI (pure half + the one loader).
 *
 * A row says which session it is (short id), when it was last used, how big it is, WHERE it was started (folder), what it began with (first
 * prompt), whether it is the session this window is in ("this window") and whether a scheduled job created it ("scheduled"). The list is
 * paged (PAGE_SIZE rows a page; `/continue 2` shows the next). Session files carry no folder field before this change: `cwd` and `origin`
 * are written into the `.meta.json` of NEW sessions only (the orchestrator, on the first turn); an older session simply has no folder and no
 * scheduled flag, and its file is never rewritten.
 *
 * @module session/sessionListing
 */
import { open } from 'fs/promises';
import * as path from 'path';

/** Rows per page. */
export const SESSION_PAGE_SIZE = 20;

/** What `.meta.json` may carry beyond the typed fields (kept out of the shared types package: read and written through this shape). */
export interface SessionMetaExtras {
  /** The folder the session was started in. New sessions only. */
  cwd?: string;
  /** How the session began: 'schedule' for a scheduled job (the SessionStart sources), 'new' and the rest for the person. */
  origin?: string;
  title?: string;
  currentModel?: string;
}

export interface SessionListItem {
  sessionId: string;
  lastModified: Date;
  messageCount: number;
  fileSize: number;
  meta?: SessionMetaExtras | null;
  firstPrompt?: string;
}

export interface SessionRow {
  /** 1-based number across ALL pages (what `/resume <n>` of the same list means). */
  n: number;
  sessionId: string;
  shortId: string;
  age: string;
  lastModified: Date;
  messages: number;
  sizeKb: string;
  /** This window is in it. */
  current: boolean;
  /** A scheduled job created it. */
  scheduled: boolean;
  folder?: string;
  firstPrompt?: string;
  title?: string;
  model?: string;
}

export interface SessionPage {
  rows: SessionRow[];
  /** 1-based, clamped into range. */
  page: number;
  pageCount: number;
  total: number;
  pageSize: number;
  /** Every session id of the list, newest first (a number typed after the list means ids[n - 1], whatever page was shown). */
  ids: string[];
  /** False when a current session id was given and it has no row (this window's new session has no file until its first turn). */
  windowSessionListed: boolean;
}

/** Short relative age: "just now", "5m ago", "3h ago", "yesterday", "4d ago", "2w ago", else the date. Pure given `now`. */
export function sessionAge(date: Date, now: Date = new Date()): string {
  const ms = now.getTime() - date.getTime();
  const mins = Math.floor(ms / 60000);
  const hours = Math.floor(ms / 3600000);
  const days = Math.floor(ms / 86400000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days}d ago`;
  if (days < 30) return `${Math.floor(days / 7)}w ago`;
  return date.toISOString().slice(0, 10);
}

/** A scheduled job's session: its recorded origin is the schedule source. */
export function isScheduledOrigin(origin: unknown): boolean {
  return typeof origin === 'string' && origin.trim().toLowerCase() === 'schedule';
}

/** The folder as a person reads it: the home prefix as `~`, a long path cut from the left. */
export function displayFolder(cwd: string | undefined, home: string | undefined, max = 40): string | undefined {
  if (!cwd) return undefined;
  let p = cwd;
  if (home && (p === home || p.startsWith(home + path.sep))) p = '~' + p.slice(home.length);
  return p.length > max ? '…' + p.slice(p.length - (max - 1)) : p;
}

/** One line of text from a prompt: whitespace flattened, system reminders dropped, capped. */
export function promptPreview(text: unknown, max = 60): string | undefined {
  if (typeof text !== 'string') return undefined;
  const t = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ').replace(/<harness-note[\s\S]*?<\/harness-note>/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return undefined;
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

/** The first prompt the PERSON typed, from the first lines of a session file (a message record: `{type:'user', message:{content}}`). */
export function firstPromptOfLines(lines: string[]): string | undefined {
  for (const line of lines) {
    if (!line.trim()) continue;
    let rec: any;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec?.type !== 'user') continue;
    const content = rec?.message?.content;
    let text: string | undefined;
    if (typeof content === 'string') text = content;
    else if (Array.isArray(content)) text = content.filter((p: any) => p?.type === 'text' && typeof p.text === 'string').map((p: any) => p.text).join(' ');
    const preview = promptPreview(text, 120);
    if (preview && !/^\[?(?:harness-note|tool_result)/i.test(preview)) return preview;
  }
  return undefined;
}

/** Read only the head of a session file (never the whole file) and return its first prompt. */
export async function readFirstPrompt(filePath: string, maxBytes = 96 * 1024): Promise<string | undefined> {
  let fh;
  try {
    fh = await open(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    const head = buf.subarray(0, bytesRead).toString('utf8');
    const lines = head.split('\n');
    if (bytesRead === maxBytes) lines.pop();   // the last line may be cut
    return firstPromptOfLines(lines);
  } catch {
    return undefined;
  } finally {
    try { await fh?.close(); } catch { /* ignore */ }
  }
}

/** Build one page of rows from items already sorted newest first. Pure. */
export function buildSessionPage(
  items: SessionListItem[],
  opts: { currentSessionId?: string; page?: number; pageSize?: number; now?: Date; home?: string } = {},
): SessionPage {
  const pageSize = opts.pageSize && opts.pageSize > 0 ? opts.pageSize : SESSION_PAGE_SIZE;
  const total = items.length;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(pageCount, Math.max(1, Math.floor(opts.page ?? 1) || 1));
  const start = (page - 1) * pageSize;
  const rows: SessionRow[] = items.slice(start, start + pageSize).map((it, i) => ({
    n: start + i + 1,
    sessionId: it.sessionId,
    shortId: it.sessionId.slice(0, 8),
    age: sessionAge(it.lastModified, opts.now),
    lastModified: it.lastModified,
    messages: it.messageCount,
    sizeKb: (it.fileSize / 1024).toFixed(1),
    current: !!opts.currentSessionId && it.sessionId === opts.currentSessionId,
    scheduled: isScheduledOrigin(it.meta?.origin),
    folder: displayFolder(it.meta?.cwd, opts.home),
    firstPrompt: it.firstPrompt,
    title: it.meta?.title,
    model: it.meta?.currentModel,
  }));
  const windowSessionListed = !opts.currentSessionId || items.some((i) => i.sessionId === opts.currentSessionId);
  return { rows, page, pageCount, total, pageSize, ids: items.map((i) => i.sessionId), windowSessionListed };
}

/** What the model column shows for a session whose record carries no model (sessions made before the model was recorded). */
export const NO_MODEL_TEXT = '—';

/** The model of a session as a person reads it: the id the record holds, cut with an ellipsis when long, or "—" when it holds none. Same words in every TUI. */
export function sessionModelText(model: string | undefined | null, max = 26): string {
  const m = typeof model === 'string' ? model.trim() : '';
  if (!m) return NO_MODEL_TEXT;
  return m.length > max ? m.slice(0, max - 1) + '…' : m;
}

/** The tags a row shows after its id: "this window", "scheduled". */
export function rowTags(r: Pick<SessionRow, 'current' | 'scheduled'>): string[] {
  return [...(r.current ? ['this window'] : []), ...(r.scheduled ? ['scheduled'] : [])];
}

/** The plain-text lines of one row (2 lines at most): the facts, then the folder and the first prompt when the record has them. */
export function formatSessionRowLines(r: SessionRow, width = 100): string[] {
  const tags = rowTags(r);
  const head = `${String(r.n).padStart(3)}. ${r.shortId}  ${r.age.padEnd(10)} ${String(r.messages).padStart(4)} msgs ${r.sizeKb.padStart(7)} KB  ${sessionModelText(r.model)}${tags.length ? '  [' + tags.join(', ') + ']' : ''}`;
  const detail = [r.folder, r.firstPrompt ? `“${r.firstPrompt}”` : undefined].filter(Boolean).join('  ');
  const out = [head.length > width ? head.slice(0, width - 1) + '…' : head];
  if (detail) { const d = '       ' + detail; out.push(d.length > width ? d.slice(0, width - 1) + '…' : d); }
  return out;
}

/** Said at the top of the list when this window's own session has no row yet (a new session has no file until its first turn). '' otherwise. */
export function sessionListHeader(p: Pick<SessionPage, 'windowSessionListed'>): string {
  return p.windowSessionListed ? '' : 'this window: new session, nothing saved yet';
}

/** The footer under a page: where it is and how to see the others. */
export function sessionPageFooter(p: Pick<SessionPage, 'page' | 'pageCount' | 'total'>): string {
  if (p.total === 0) return 'No previous sessions.';
  const more = p.page < p.pageCount ? `  ·  /continue ${p.page + 1} shows the next` : '';
  const back = p.page > 1 ? `  ·  /continue ${p.page - 1} shows the previous` : '';
  return `page ${p.page} of ${p.pageCount} (${p.total} sessions)${more}${back}`;
}

/** The minimal store surface the loader needs (JSONLHistoryStore satisfies it structurally). */
export interface SessionListingStore {
  listSessions(): Promise<Array<{ sessionId: string; filePath: string; messageCount: number; fileSize: number; lastModified: Date }>>;
  loadMetadata(sessionId: string): Promise<unknown>;
  /** Optional: the flat and the workspace metadata files together (JSONLHistoryStore.loadMetadataMerged). */
  loadMetadataMerged?(sessionId: string): Promise<unknown>;
}

/**
 * List, sort (newest first) and read the extras of ONE page only (meta + the head of the file): a store of hundreds of sessions costs a
 * page's worth of reads. Never throws on a single unreadable session.
 */
export async function loadSessionPage(
  store: SessionListingStore,
  opts: { currentSessionId?: string; page?: number; pageSize?: number; now?: Date; home?: string } = {},
): Promise<SessionPage> {
  const all = (await store.listSessions()).slice().sort((a, b) => b.lastModified.getTime() - a.lastModified.getTime());
  const bare: SessionListItem[] = all.map((s) => ({ sessionId: s.sessionId, lastModified: s.lastModified, messageCount: s.messageCount, fileSize: s.fileSize }));
  const first = buildSessionPage(bare, opts);
  const byId = new Map(all.map((s) => [s.sessionId, s]));
  await Promise.all(first.rows.map(async (row, i) => {
    const item = bare[row.n - 1]!;
    try { item.meta = (await (store.loadMetadataMerged ? store.loadMetadataMerged(row.sessionId) : store.loadMetadata(row.sessionId))) as SessionMetaExtras | null; } catch { /* no meta */ }
    const file = byId.get(row.sessionId)?.filePath;
    if (file) item.firstPrompt = await readFirstPrompt(file);
    void i;
  }));
  return buildSessionPage(bare, opts);
}
