/**
 * canonIdle — collapse IDLE SCHEDULED TURNS in the canonical line (2026-12-17; owner: "keep deleting the intermediate cron and mail
 * blocks and replace with 'nothing new to report between xx:xx:xx and xx:xx:xx'").
 *
 * A session with scheduled turns (a cron prompt every 20 minutes, a keep-warm ping, a mailbox check) stores hundreds of
 * exchanges a day in which nothing happened: the cron prompt, a read-only look at job state / mail, a one-line reply, the harness's
 * bookkeeping around it (hook attachments, queue operations, api-request telemetry). This module replaces a RUN of such exchanges in
 * the CANONICAL tier (`canon/…`, never `native/…`) with ONE `canon-idle-span` record.
 *
 * DEFINITION (mechanical; same for every harness the translator handles, because it reads the canonical record, not the native one)
 *   scheduled turn   a user turn (a `user` record that is not a tool result, summary or sidechain) that EITHER the harness marks as
 *                    scheduled (Claude Code: an `isMeta` user record whose `turnOrigin` is `scheduled`, preceded by a
 *                    `system/scheduled_task_fire` record) OR whose text starts with one of the CONFIGURED tags: env CANON_IDLE_TAGS
 *                    (comma-separated prefixes, e.g. "[nightly-check],[quiet-poll]") and/or `canon/IDLE_TAGS.json` in the store
 *                    ({"tags": [...]}). The built-in tag list is EMPTY; a harness without its own marker (nexus-cortex, grok, gemini)
 *                    needs the configured tags.
 *   exchange         the scheduled-task record the harness wrote just before it (Claude Code `system/scheduled_task_fire`), the user
 *                    turn, and every record up to the next user turn (assistant, tool results, stop-hook / duration system records)
 *   idle exchange    a scheduled turn whose exchange has NO effect: every tool call is read-only (Read / Grep / Glob / list / tool
 *                    search, or a shell command that passes `isReadOnlyShell`: date, ls, cat, tail, grep, df, ps, job listing, mail
 *                    READ or peek, `vastai show`, read-only git …); no file write or edit, no mail SEND, no agent launch, no cron
 *                    change, no background command, no MCP tool; the final assistant reply is at most CANON_IDLE_MAX_REPLY chars (600);
 *                    the whole exchange is at most CANON_IDLE_MAX_BYTES (96 KB); it is complete (not still being answered at EOF)
 *   blocked notice   a hook-blocked prompt's `system` record ("UserPromptSubmit operation blocked by hook: <reason>",
 *                    promptSubmitEnding.kind blocked_by_hook) whose reason starts with a configured tag: idle by construction
 *   span             a run of ≥ CANON_IDLE_MIN_RUN (2) consecutive idle exchanges / blocked notices. Anything else breaks the run and
 *                    is kept whole (a human prompt, a monitor turn that did work, a compaction boundary, a record that fails the test).
 *
 * THE SPAN RECORD (type system, subtype canon_idle_span, kind canon-idle-span): content = "Nothing new between <first PT time> and
 * <last PT time> (America/Los_Angeles): N "nightly-check" turns, M "quiet-poll" turns …"; idleSpan.{firstTs,lastTs} are UTC ISO-8601
 * ("Z"), the store's timestamp convention; idleSpan.counts per tag, .blockedNotices, .native = {file, lineStart, lineEnd} = the native
 * logical-file lines the span stands for (concatenate the native parts of that session in order; lines are 1-based), .firstUuid/.lastUuid,
 * .eventsCollapsed. uuid = `idle-span-<first collapsed uuid>` (deterministic, stable while the span grows). The record after a span has
 * its parentUuid re-pointed at the span (chain integrity is lint-enforced: a dangling parent drops everything upstream in the renderer).
 *
 * THE EVENTS SIDECAR: events (hook attachments, queue operations, api-request telemetry …) that lie inside a collapsed span are not
 * written to `<id>.events.jsonl`; their count and bytes are in idleSpan.eventsCollapsed. The native tier keeps all of them.
 *
 * FORWARD-ONLY + APPEND-ONLY: records stamped before the collapse epoch (`canon/IDLE_COLLAPSE.json` {"from": ISO}, written the first
 * time translate runs with the feature on; env CANON_IDLE_COLLAPSE_FROM overrides) are never collapsed, so no stored part of an existing
 * session changes. A span that is still growing at the end of the native session is emitted as UNSTABLE output (canonTranslate's
 * `stableBytes` mechanism): it sits in the open tail part (≤ 256 KB), is rewritten there on the next sync while it grows, and is sealed
 * only once a later record closes it. A sealed part is never rewritten.
 *
 * Switch: ON by default; off with CANON_IDLE_COLLAPSE=0 (or `idleCollapse: false` in CanonTranslateOptions).
 *
 * @module canon/canonIdle
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { TOOL_CONCEPTS } from './canonTools.js';

/** Built-in tag prefixes: none. Scheduled turns are recognised from the harness's own marker; tags come from configuration only. */
export const SCHEDULED_TAGS: string[] = [];
export const IDLE_RULE_VERSION = 'v1';
export const IDLE_TZ = 'America/Los_Angeles';

export interface IdleOptions {
  enabled: boolean;
  /** Records stamped before this instant (ms) are never collapsed. */
  fromMs: number;
  maxReplyChars: number;
  maxExchangeBytes: number;
  minRun: number;
  tags: string[];
}

/** Tag prefixes stored in the store: `canon/IDLE_TAGS.json` = {"tags": ["[nightly-check]", …]}. Missing / unreadable = none. */
export function loadIdleTags(store: string): string[] {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(store, 'canon', 'IDLE_TAGS.json'), 'utf8'));
    return Array.isArray(j?.tags) ? j.tags.filter((t: unknown) => typeof t === 'string' && t.trim()).map((t: string) => t.trim()) : [];
  } catch { return []; }
}

export function resolveIdleOptions(o: Partial<IdleOptions> & { fromIso?: string; fileTags?: string[] } = {}, env: NodeJS.ProcessEnv = process.env): IdleOptions {
  const num = (v: string | undefined, d: number) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
  const extra = (env.CANON_IDLE_TAGS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const fromIso = o.fromIso ?? env.CANON_IDLE_COLLAPSE_FROM;
  const fromMs = o.fromMs ?? (fromIso ? Date.parse(fromIso) : NaN);
  return {
    enabled: o.enabled ?? env.CANON_IDLE_COLLAPSE !== '0',
    fromMs: Number.isFinite(fromMs) ? fromMs : Infinity,   // no epoch known = collapse nothing (fail safe)
    maxReplyChars: o.maxReplyChars ?? num(env.CANON_IDLE_MAX_REPLY, 600),
    maxExchangeBytes: o.maxExchangeBytes ?? num(env.CANON_IDLE_MAX_BYTES, 96 * 1024),
    minRun: o.minRun ?? Math.max(2, Math.floor(num(env.CANON_IDLE_MIN_RUN, 2))),
    tags: o.tags ?? [...new Set([...SCHEDULED_TAGS, ...(o.fileTags ?? []), ...extra])],
  };
}

// ── tool / command classification ─────────────────────────────────────────────

const CONCEPT_OF = new Map<string, string>();
for (const [concept, byH] of Object.entries(TOOL_CONCEPTS)) for (const names of Object.values(byH)) for (const n of names ?? []) CONCEPT_OF.set(n, concept);
const READONLY_CONCEPTS = new Set(['read_file', 'list_dir', 'glob', 'grep', 'tool_search']);
const READONLY_TOOLS = new Set(['BashOutput', 'TaskOutput', 'CronList', 'TaskList', 'TaskGet', 'ListMcpResourcesTool']);

/** Split a shell line into simple commands at unquoted ; && || | and newlines. null = something this checker will not reason about. */
function splitShell(cmd: string): string[] | null {
  const segs: string[] = []; let cur = ''; let q: string | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (q) { cur += c; if (c === q) q = null; else if (c === '\\' && q === '"') { cur += cmd[++i] ?? ''; } continue; }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === '\\') { cur += c + (cmd[++i] ?? ''); continue; }
    if (c === '`') return null;
    if (c === '$' && cmd[i + 1] === '(') return null;
    if (c === '<' && (cmd[i + 1] === '<' || cmd[i + 1] === '(')) return null;
    if (c === '>' ) {
      const rest = cmd.slice(i);
      const m = rest.match(/^>&\d|^>\s*\/dev\/null|^>>?\s*\/dev\/null/);
      if (!m) return null;                                   // any other redirect = a file write
      cur += m[0]; i += m[0].length - 1; continue;
    }
    if (c === '&') {
      if (cmd[i + 1] === '&') { segs.push(cur); cur = ''; i++; continue; }
      if (cmd[i + 1] === '>') { cur += c; continue; }          // &>/dev/null (the '>' branch checks the target)
      return null;                                           // trailing & = background
    }
    if (c === ';' || c === '\n') { segs.push(cur); cur = ''; continue; }
    if (c === '|') { segs.push(cur); cur = ''; if (cmd[i + 1] === '|') i++; continue; }
    cur += c;
  }
  if (q) return null;
  segs.push(cur);
  return segs.map((s) => s.trim()).filter(Boolean);
}
function words(seg: string): string[] | null {
  const out: string[] = []; let cur = ''; let q: string | null = null; let has = false;
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]!;
    if (q) { if (c === q) q = null; else cur += c; continue; }
    if (c === "'" || c === '"') { q = c; has = true; continue; }
    if (c === '\\') { cur += seg[++i] ?? ''; has = true; continue; }
    if (/\s/.test(c)) { if (has || cur) { out.push(cur); cur = ''; has = false; } continue; }
    cur += c; has = true;
  }
  if (q) return null;
  if (has || cur) out.push(cur);
  return out;
}
const SIMPLE_READ = new Set(['date', 'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'df', 'du', 'ps', 'pgrep', 'uptime', 'echo', 'printf',
  'sort', 'uniq', 'cut', 'tr', 'stat', 'test', '[', 'true', 'free', 'nproc', 'pwd', 'whoami', 'id', 'hostname', 'uname', 'basename', 'dirname',
  'realpath', 'readlink', 'which', 'jq', 'sleep', 'cd', 'nl', 'column', 'tac', 'seq']);
/** First non-option word, skipping the value of `-C <dir>` / `-c <cfg>` / `-t <target>` style options. */
function firstSub(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-C' || a === '-c' || a === '-L' || a === '-S' || a === '--git-dir' || a === '--work-tree') { i++; continue; }
    if (!a.startsWith('-')) return a;
  }
  return undefined;
}
function readOnlySimple(seg: string): boolean {
  let w = words(seg); if (!w || !w.length) return false;
  while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]!)) w = w.slice(1);          // leading VAR=val
  if (!w.length) return true;
  const base = w[0]!.split('/').pop()!;
  const args = w.slice(1);
  if (base === 'timeout' || base === 'time' || base === 'nice') return readOnlySimple(args.filter((a, i) => !(base === 'timeout' && i === 0 && /^[0-9.]+[smhd]?$/.test(a))).join(' '));
  if (SIMPLE_READ.has(base)) return true;
  if (base === 'find') return !args.some((a) => /^-(exec|execdir|delete|ok|okdir|fprint|fprintf|fls)$/.test(a));
  if (base === 'sed') return !args.some((a) => /^-[a-zA-Z]*i|^--in-place/.test(a));
  if (base === 'awk') { const body = args.join(' '); return !/[>]|system\s*\(|getline|\|/.test(body); }
  if (base === 'git') { const sub = firstSub(args); return !!sub && ['status', 'log', 'diff', 'show', 'ls-files', 'rev-parse', 'rev-list', 'describe', 'shortlog', 'blame'].includes(sub); }
  if (base === 'tmux') { const sub = firstSub(args); return !!sub && ['ls', 'list-sessions', 'list-windows', 'list-panes', 'has-session', 'capture-pane', 'display', 'display-message'].includes(sub); }
  if (base === 'vastai') return args[0] === 'show';
  if (base === 'job.sh' || /(^|\/)job\.sh$/.test(w[0]!)) return ['ls', 'tail'].includes(args[0] ?? '');
  if (base === 'bash' || base === 'sh') {
    const script = args.find((a) => !a.startsWith('-')); if (!script) return false;
    const rest = args.slice(args.indexOf(script) + 1);
    return /(^|\/)job\.sh$/.test(script) && ['ls', 'tail'].includes(rest[0] ?? '');
  }
  if (base === 'python3' || base === 'python') {
    const script = args.find((a) => !a.startsWith('-')); if (!script) return false;
    const rest = args.slice(args.indexOf(script) + 1);
    if (/(^|\/)mail\.py$/.test(script)) return ['read', 'peek'].includes(rest[0] ?? '') && !rest.includes('send');   // mail READ / peek; never send
    return false;
  }
  return false;
}
/** True when every command of a shell line is on the read-only allow-list (and nothing writes, backgrounds or substitutes). */
export function isReadOnlyShell(cmd: unknown): boolean {
  if (typeof cmd !== 'string' || !cmd.trim()) return false;
  const segs = splitShell(cmd);
  return !!segs && segs.length > 0 && segs.every(readOnlySimple);
}
/** A tool_use block is a no-effect call. */
export function isReadOnlyToolUse(b: any): boolean {
  const name: string = b?.name ?? '';
  const concept = CONCEPT_OF.get(name);
  if (READONLY_TOOLS.has(name) || (concept && READONLY_CONCEPTS.has(concept))) return true;
  if (concept === 'shell') {
    const inp = b.input ?? {};
    if (inp.run_in_background || inp.background) return false;
    return isReadOnlyShell(inp.command ?? inp.cmd);
  }
  return false;                                     // Write, Edit, Agent/Task, Cron*, MCP, Web*, Todo*, notebook, … = effects
}

// ── record reading ────────────────────────────────────────────────────────────

const isoOf = (v: any, fb: string): string => { const t = Date.parse(v ?? ''); return Number.isFinite(t) ? new Date(t).toISOString() : fb; };
function textOf(o: any): string {
  const c = o?.message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) for (const b of c) if (b && b.type === 'text' && typeof b.text === 'string') return b.text;
  return typeof o?.content === 'string' ? o.content : '';
}
function allText(o: any): string {
  const c = o?.message?.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('\n') : '';
}
function isTurnStart(o: any): boolean {
  if (!o || o.type !== 'user' || o.isCompactSummary || o.isSidechain || o.synthetic) return false;
  const c = o.message?.content;
  if (Array.isArray(c) && c.some((b: any) => b?.type === 'tool_result')) return false;
  if (o.isMeta && o.turnOrigin !== 'scheduled') return false;     // injected context (skill bodies …) is part of an exchange, not a turn
  return true;
}
/** True when the harness itself marks the user turn as scheduled (Claude Code: isMeta + turnOrigin scheduled). */
export function harnessScheduled(o: any): boolean { return !!o && o.type === 'user' && o.turnOrigin === 'scheduled'; }
/** Short key of a tag-led text, or null when the text starts with none of the configured tags. */
export function scheduledTag(text: string, tags: string[]): string | null {
  const t = text.trimStart();
  for (const tag of tags) if (t.startsWith(tag)) return normTag(t.slice(0, 40));
  return null;
}
/** `[some-tag] rest` → `some-tag` (lower-cased, non-alphanumerics folded to '-'); no bracket → `scheduled`. */
function normTag(s: string): string {
  const m = s.match(/^\s*\[([^\]\[]+)\]?/);
  const n = (m?.[1] ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return n || 'scheduled';
}
function blockedNoticeTag(o: any, tags: string[]): string | null {
  if (!o || o.type !== 'system') return null;
  const kind = o.promptSubmitEnding?.ending?.kind;
  const reason: string = o.promptSubmitEnding?.ending?.reason ?? (typeof o.content === 'string' ? o.content.split('\n').slice(1).join('\n') : '');
  if (kind !== 'blocked_by_hook' && !/blocked by hook/.test(String(o.content ?? ''))) return null;
  return scheduledTag(String(reason), tags);       // only a hook reason that starts with a configured tag is a scheduled-prompt notice
}
const escRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ── span building ─────────────────────────────────────────────────────────────

function ptParts(iso: string): { text: string; utc: string } {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { text: iso, utc: iso };
  const f = new Intl.DateTimeFormat('en-US', { timeZone: IDLE_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'short' });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { text: `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} ${p.timeZoneName}`, utc: d.toISOString().slice(0, 19) + 'Z' };
}
export function renderSpanText(s: { firstTs: string; lastTs: string; counts: Record<string, number>; blockedNotices: number }): string {
  const a = ptParts(s.firstTs), b = ptParts(s.lastTs);
  const parts = Object.entries(s.counts).map(([t, n]) => `${n} "${t}" turn${n === 1 ? '' : 's'}`);
  const blocked = s.blockedNotices ? `; ${s.blockedNotices} of them were stopped by the gate before the model saw them` : '';
  return `Nothing new between ${a.text} and ${b.text} (${IDLE_TZ}): ${parts.join(', ') || 'no turns'}${blocked}.`;
}

interface Entry { k: 'rec' | 'ev' | 'cut'; line: string; obj?: any; bytes: number }
interface Elem {
  tag: string; blocked: boolean; entries: Entry[];
  firstTs: string; lastTs: string; firstUuid?: string; lastUuid?: string; firstLine: number; firstRef: string;
  uuids: string[]; recBytes: number; evN: number; evBytes: number; sessionId?: string; timeline?: any; parent?: any;
}
interface Cand extends Elem { toolsOk: boolean; reason: string; finalText: string; lastAsst: any; openUses: Set<string>; overflow: boolean }

export interface IdleCollapserDeps {
  write: (s: string) => void;           // canonical line sink (the translator's real output)
  pushEvent: (l: string) => void;       // events sidecar sink (line without '\n')
  markCut: () => void;                  // translator: eventCuts.push(eventsBytes) — called where a segment cut belongs
  harness: string;
  nativeRel: string;
  options: IdleOptions;
  /** receives debug decisions (tests) */
  trace?: (m: string) => void;
}
export interface IdleStats { spans: number; exchanges: number; blocked: number; recordsCollapsed: number; bytesCollapsed: number; eventsCollapsed: number; eventBytesCollapsed: number }

/**
 * Sits between the translator's emission calls and the output writers. Everything outside a candidate window passes straight through;
 * a window (scheduled-task record, scheduled user turn, blocked notice) is held until its exchange is complete, then collapsed or released.
 * Memory is bounded: a candidate over maxExchangeBytes is released at once, and only the first (minRun-1) elements of a run keep raw entries.
 */
export class IdleCollapser {
  readonly stats: IdleStats = { spans: 0, exchanges: 0, blocked: 0, recordsCollapsed: 0, bytesCollapsed: 0, eventsCollapsed: 0, eventBytesCollapsed: 0 };
  private pre: Entry[] = []; private preBytes = 0;          // events/cuts since the last canonical record (they may belong to the next window)
  private fire: Entry[] | null = null;                      // scheduled_task_fire marker (+ its pre events), waiting for its user turn
  private cand: Cand | null = null;
  private run: Elem[] = [];
  private runCuts: Entry[] = [];
  private collapsedTo = new Map<string, string>();
  private lastRecLine = 0;
  private readonly tagRe: RegExp | null;
  constructor(private readonly d: IdleCollapserDeps) {
    const tags = d.options.tags.filter(Boolean);
    this.tagRe = tags.length ? new RegExp('"(?:content|text)":"\\s*(?:' + tags.map(escRe).join('|') + ')') : null;   // cheap pre-filter on the head of a line
  }
  private get o() { return this.d.options; }

  /** A canonical record (a JSON line WITH its trailing '\n'). */
  record(line: string): void {
    const held = !!(this.cand || this.fire || this.run.length);
    let obj: any = undefined;
    if (line.length <= 400_000 && (held || line.indexOf('scheduled_task_fire') >= 0 || line.indexOf('blocked by hook') >= 0 || line.indexOf('"turnOrigin":"scheduled"') >= 0 || (this.tagRe !== null && this.tagRe.test(line.slice(0, 6000))))) {
      try { obj = JSON.parse(line); } catch { obj = undefined; }
    }
    if (!obj || typeof obj !== 'object') { this.closeAll(this.lastRecLine + 1); this.emitRaw({ k: 'rec', line, bytes: Buffer.byteLength(line) }); return; }
    const ent: Entry = { k: 'rec', line, obj, bytes: Buffer.byteLength(line) };
    const ts = Date.parse(obj.timestamp ?? '');
    const eligible = Number.isFinite(ts) && ts >= this.o.fromMs;
    const myLine: number = obj.provenance?.line ?? this.lastRecLine + 1;
    this.lastRecLine = myLine;

    if (obj.type === 'system' && obj.subtype === 'scheduled_task_fire') {
      this.closeCand(false);
      if (this.fire) this.flushFireRaw();
      this.fire = [...this.takePre(), ent]; return;
    }
    if (isTurnStart(obj)) {
      this.closeCand(false);
      const tag = eligible ? (scheduledTag(textOf(obj), this.o.tags) ?? (harnessScheduled(obj) ? normTag(textOf(obj)) : null)) : null;
      if (tag) {
        const entries = [...(this.fire ?? this.takePre()), ent]; this.fire = null;
        this.cand = this.newElem(tag, false, entries, obj, ts) as Cand;
        Object.assign(this.cand, { toolsOk: true, reason: '', finalText: '', lastAsst: null, openUses: new Set<string>(), overflow: false });
        return;
      }
      this.closeAll(myLine); this.emitRaw(ent); return;
    }
    const noticeTag = eligible ? blockedNoticeTag(obj, this.o.tags) : null;
    if (noticeTag) {
      this.closeCand(false);
      const entries = [...(this.fire ?? this.takePre()), ent]; this.fire = null;
      this.addElem(this.newElem(noticeTag, true, entries, obj, ts)); return;
    }
    if (obj.type === 'system' && (obj.promptSubmitEnding?.ending?.kind === 'blocked_by_hook' || /blocked by hook/.test(String(obj.content ?? '')))) {
      // a hook-blocked prompt that is not a configured scheduled tag: a new prompt attempt, so it ends any open exchange and is kept whole
      this.closeCand(false); this.closeAll(myLine); this.emitRaw(ent); return;
    }
    const breaker = (obj.type === 'system' && obj.subtype === 'compact_boundary') || !!obj.isCompactSummary
      || !(obj.type === 'user' || obj.type === 'assistant' || obj.type === 'system' || obj.type === 'file-history-snapshot');
    if (this.cand && !breaker) { this.feedCand(ent); return; }
    this.closeCand(false);
    this.closeAll(myLine); this.emitRaw(ent);
  }

  /** A sidecar event line (no trailing newline). */
  event(l: string): void {
    const e: Entry = { k: 'ev', line: l, bytes: Buffer.byteLength(l) + 1 };
    if (this.cand) { this.cand.entries.push(e); this.cand.evN++; this.cand.evBytes += e.bytes; this.guardSize(); return; }
    if (this.fire) { this.fire.push(e); return; }
    this.pre.push(e); this.preBytes += e.bytes;
    if (this.preBytes > 8 * 1024 * 1024 && !this.run.length) this.releasePre();      // never hoard events (api-request blobs are huge)
  }
  /** The translator read a native segment boundary: an events cut point belongs here. */
  cut(): void {
    const e: Entry = { k: 'cut', line: '', bytes: 0 };
    if (this.cand) this.cand.entries.push(e); else if (this.fire) this.fire.push(e); else this.pre.push(e);
  }

  /** End of the native session. `lastLine`: the last native logical line read. */
  finish(lastLine: number): void {
    this.closeCand(true);
    if (this.fire) { const f = this.fire; this.fire = null; this.closeRun(undefined, lastLine); this.releaseEntries(f); }
    this.closeRun(undefined, lastLine);
    this.releasePre();
  }

  // ── internals ──
  /** End everything held before a kept record at native line `before`: the gate's fire marker (raw), the run (span or raw), pre events. */
  private closeAll(before: number) {
    if (this.cand) this.closeCand(false);
    if (this.fire) { const f = this.fire; this.fire = null; this.closeRun(this.firstLineOf(f) ?? before); this.releaseEntries(f); }
    this.closeRun(before);
    this.releasePre();
  }
  private flushFireRaw() { if (this.fire) { const f = this.fire; this.fire = null; this.closeRun(this.firstLineOf(f) ?? this.lastRecLine); this.releaseEntries(f); } }
  private firstLineOf(es: Entry[]): number | undefined { for (const e of es) if (e.k === 'rec') return e.obj?.provenance?.line; return undefined; }
  private takePre(): Entry[] { const p = this.pre; this.pre = []; this.preBytes = 0; return p; }
  private newElem(tag: string, blocked: boolean, entries: Entry[], obj: any, ts: number): Elem {
    const recs = entries.filter((e) => e.k === 'rec');
    const evs = entries.filter((e) => e.k === 'ev');
    const first = recs[0]!.obj;
    return {
      tag, blocked, entries, firstTs: isoOf(first.timestamp, new Date(ts).toISOString()), lastTs: new Date(ts).toISOString(),
      firstUuid: first.uuid, lastUuid: obj.uuid, firstLine: first.provenance?.line ?? 0, firstRef: first.provenance?.ref ?? '',
      uuids: recs.map((e) => e.obj.uuid).filter(Boolean), recBytes: recs.reduce((n, e) => n + e.bytes, 0), evN: evs.length, evBytes: evs.reduce((n, e) => n + e.bytes, 0),
      sessionId: obj.sessionId ?? first.sessionId, timeline: first.timeline, parent: first.parentUuid,
    };
  }
  private guardSize() {
    const c = this.cand; if (!c) return;
    if (c.recBytes + c.evBytes > this.o.maxExchangeBytes * 4 || c.recBytes > this.o.maxExchangeBytes) c.overflow = true;
  }
  private feedCand(ent: Entry) {
    const c = this.cand!; const o = ent.obj;
    c.entries.push(ent); c.recBytes += ent.bytes; if (o.uuid) c.uuids.push(o.uuid);
    const ts = Date.parse(o.timestamp ?? ''); if (Number.isFinite(ts)) c.lastTs = new Date(ts).toISOString();
    c.lastUuid = o.uuid ?? c.lastUuid;
    if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
      c.lastAsst = o; const t = allText(o); if (t) c.finalText = t;
      for (const b of o.message.content) if (b?.type === 'tool_use') { if (!isReadOnlyToolUse(b)) { c.toolsOk = false; c.reason ||= `effect tool ${b.name}`; } if (b.id) c.openUses.add(b.id); }
    } else if (o.type === 'user' && Array.isArray(o.message?.content)) {
      for (const b of o.message.content) if (b?.type === 'tool_result' && b.tool_use_id) c.openUses.delete(b.tool_use_id);
    }
    this.guardSize();
    if (c.overflow || !c.toolsOk) {                                  // can no longer be idle: stop buffering, release it now
      this.cand = null; this.closeRun(c.firstLine); this.releaseEntries(c.entries);
    }
  }
  private idleVerdict(c: Cand, eof: boolean): boolean {
    if (c.overflow || !c.toolsOk) return false;
    if (c.finalText.length > this.o.maxReplyChars) { c.reason ||= 'long reply'; return false; }
    if (c.recBytes > this.o.maxExchangeBytes) { c.reason ||= 'big exchange'; return false; }
    if (eof) {                                                       // an exchange still being answered is not settled
      if (c.openUses.size) return false;
      const blocks = c.lastAsst?.message?.content;
      if (Array.isArray(blocks) && blocks.some((b: any) => b?.type === 'tool_use')) return false;
    }
    return true;
  }
  private closeCand(eof: boolean) {
    const c = this.cand; if (!c) return;
    this.cand = null;
    if (this.idleVerdict(c, eof)) { this.d.trace?.(`idle ${c.tag} ${c.firstTs}`); this.addElem(c); return; }
    this.d.trace?.(`keep ${c.tag} ${c.firstTs} ${c.reason}`);
    this.closeRun(c.firstLine); this.releaseEntries(c.entries);
  }
  private addElem(e: Elem) {
    this.run.push(e);
    if (this.run.length < this.o.minRun) return;
    // from here the run WILL collapse: drop every raw line, keep only the events-cut markers (zero bytes, order matters)
    for (const x of this.run) { for (const en of x.entries) if (en.k === 'cut') this.runCuts.push(en); x.entries = []; }
  }
  /** Emit the held run: a span record when it holds ≥ minRun elements, else its raw entries. `endBefore` = the native line of the record that closes it. */
  private closeRun(endBefore?: number, lastLine?: number) {
    if (!this.run.length) return;
    const run = this.run; const cuts = this.runCuts;
    this.run = []; this.runCuts = [];
    if (run.length < this.o.minRun) { for (const e of run) this.releaseEntries(e.entries); return; }
    const first = run[0]!, last = run[run.length - 1]!;
    const counts: Record<string, number> = {}; let blocked = 0, recN = 0, recBytes = 0, evN = 0, evBytes = 0;
    for (const e of run) { counts[e.tag] = (counts[e.tag] ?? 0) + 1; if (e.blocked) blocked++; recN += e.uuids.length; recBytes += e.recBytes; evN += e.evN; evBytes += e.evBytes; }
    const lineEnd = endBefore !== undefined ? endBefore - 1 : (lastLine ?? this.lastRecLine);
    const uuid = `idle-span-${first.firstUuid ?? first.firstLine}`;
    const idleSpan = {
      rule: IDLE_RULE_VERSION, tz: IDLE_TZ, timeConvention: 'firstTs/lastTs are UTC ISO-8601 (Z), the store convention; content renders them in tz',
      firstTs: first.firstTs, lastTs: last.lastTs, exchanges: run.length, blockedNotices: blocked, counts,
      native: { file: this.d.nativeRel, lineStart: first.firstLine, lineEnd: Math.max(lineEnd, first.firstLine) },
      firstUuid: first.firstUuid, lastUuid: last.lastUuid, recordsCollapsed: recN, bytesCollapsed: recBytes,
      eventsCollapsed: { n: evN, bytes: evBytes },
    };
    const parent = typeof first.parent === 'string' ? (this.collapsedTo.get(first.parent) ?? first.parent) : first.parent;
    const rec: any = {
      ...(parent !== undefined ? { parentUuid: parent } : {}), isSidechain: false, type: 'system', subtype: 'canon_idle_span', kind: 'canon-idle-span',
      content: renderSpanText({ firstTs: idleSpan.firstTs, lastTs: idleSpan.lastTs, counts, blockedNotices: blocked }),
      level: 'info', uuid, timestamp: first.firstTs, ...(first.sessionId ? { sessionId: first.sessionId } : {}), ...(first.timeline ? { timeline: first.timeline } : {}),
      idleSpan, provenance: { harness: this.d.harness, native: this.d.nativeRel, line: first.firstLine, ref: first.firstRef },
    };
    for (const e of run) for (const u of e.uuids) this.collapsedTo.set(u, uuid);
    this.d.write(JSON.stringify(rec) + '\n');
    for (let i = 0; i < cuts.length; i++) this.d.markCut();
    const s = this.stats; s.spans++; s.exchanges += run.length - blocked; s.blocked += blocked; s.recordsCollapsed += recN; s.bytesCollapsed += recBytes; s.eventsCollapsed += evN; s.eventBytesCollapsed += evBytes;
  }
  private releasePre() { const p = this.takePre(); for (const e of p) this.emitRaw(e); }
  private releaseEntries(es: Entry[]) { for (const e of es) this.emitRaw(e); }
  private emitRaw(e: Entry) {
    if (e.k === 'cut') { this.d.markCut(); return; }
    if (e.k === 'ev') { this.d.pushEvent(e.line); return; }
    let line = e.line;
    if (this.collapsedTo.size) {
      const m = line.slice(0, 400).match(/"parentUuid":"([^"]+)"/);
      const to = m ? this.collapsedTo.get(m[1]!) : undefined;
      if (to) { try { const o = e.obj ?? JSON.parse(line); o.parentUuid = to; line = JSON.stringify(o) + '\n'; } catch { /* keep as is */ } }
    }
    this.d.write(line);
  }
}
