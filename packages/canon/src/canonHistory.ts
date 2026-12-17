/**
 * History docs — a small-markdown projection of the HUMAN-VISIBLE part of every session in a canon store (`<store>/native/**`), built so a search
 * index (the harness's prompt-time recall, `cortex canon find`) can rank "what was said" without ever touching raw transcripts.
 *
 * Field projection, never whole records: only the operator's typed text and the agent's visible reply TEXT are read out. Thinking blocks,
 * signatures, tool calls, tool results, usage and every other field are never copied. Unknown record shapes are skipped, not thrown on.
 *
 * Layout: `<outDir>/<NN>/<date>-<harness>-<sid8>-seg<S>[p<K>].md` — NN is one of HISTORY_SHARDS shard directories chosen by a hash of the session,
 * so a session that grows re-writes files in ONE shard (an index over a directory is rebuilt whole when any file in it changes: shards keep that cheap).
 * Incremental: a stream (one session file, or the ordered parts of one compaction segment) is re-read only when its part list or part sizes changed.
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';

export const HISTORY_SHARDS = 4;   // each shard is one more sgrep process per prompt: keep it small
/** Bump when the doc format changes: every stream is rebuilt once. */
export const HISTORY_FORMAT = 1;
const MAX_TURNS_PER_DOC = 200;
const MAX_BYTES_PER_DOC = 40 * 1024;
const OP_MAX = 1500;
const AGENT_HEAD = 600;
const AGENT_TAIL = 400;
const MIN_OPERATOR_CHARS = 8;
const LOCK_STALE_MS = 15 * 60_000;
const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Store enumeration

export interface NativePart { path: string; size: number; part: number }
export interface NativeStream {
  /** `<relative dir>|<stem>|<segment or ->` — stable across runs */
  key: string;
  harness: string;
  /** directory path between the harness and the file (may be empty) */
  project: string;
  /** file stem: the session id */
  session: string;
  /** compaction segment number when the stored file name carries `.seg-NNNN`, else null */
  seg: number | null;
  parts: NativePart[];
  mtimeMs: number;
}

const STREAM_FILE = /^(.+?)\.jsonl(?:\.seg-(\d+))?(?:\.part-(\d+))?$/;
const SKIP_DIR = (n: string): boolean => n === 'subagents' || n === 'tool-results' || n.endsWith('.subagents') || n.startsWith('.');

/** Every transcript stream under `<store>/native` (sidecars, subagent and tool-result directories excluded). Never throws. */
export function listNativeStreams(store: string): NativeStream[] {
  const nativeRoot = join(store, 'native');
  const found = new Map<string, NativeStream>();
  const walk = (dir: string): void => {
    let ents; try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIR(e.name)) walk(p); continue; }
      if (!e.isFile()) continue;
      const m = STREAM_FILE.exec(e.name);
      if (!m || m[1]!.endsWith('.events') || m[1]!.endsWith('.meta') || m[1]!.endsWith('.segments')) continue;
      let st; try { st = statSync(p); } catch { continue; }
      const rel = relative(nativeRoot, dirname(p)).split(sep).filter(Boolean);
      const harness = rel[0] ?? '';
      if (!harness) continue;   // a transcript directly under native/ has no harness
      const key = `${rel.join('/')}|${m[1]}|${m[2] ?? '-'}`;
      let s = found.get(key);
      if (!s) { s = { key, harness, project: rel.slice(1).join('/'), session: m[1]!, seg: m[2] !== undefined ? Number(m[2]) : null, parts: [], mtimeMs: 0 }; found.set(key, s); }
      s.parts.push({ path: p, size: st.size, part: m[3] !== undefined ? Number(m[3]) : 0 });
      s.mtimeMs = Math.max(s.mtimeMs, st.mtimeMs);
    }
  };
  walk(nativeRoot);
  for (const s of found.values()) s.parts.sort((a, b) => a.part - b.part || a.path.localeCompare(b.path));
  return [...found.values()];
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Line reading + record projection

const TAGS = /<(system-reminder|task-notification|local-command-[a-z]+|command-[a-z]+|ide_[a-z_]+|bash-[a-z]+|user-prompt-submit-hook|function_results|tool_use_error)\b[^>]*>[\s\S]*?<\/\1>/gi;
const WS = /\s+/g;
const HEAD_LOOKS_LIKE_MESSAGE = /"(?:type|role)"\s*:\s*"(?:user|assistant)"/;
/** A typed turn that starts like this is a machine turn (scheduler, hook, compaction), not a person. */
/** Extra machine-turn prefixes of the operator's own scheduled prompts: env CANON_IDLE_TAGS (the same lever the idle-turn collapse reads), comma-separated. */
const EXTRA_MACHINE_PREFIX = (process.env.CANON_IDLE_TAGS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
const MACHINE_PREFIX = [...EXTRA_MACHINE_PREFIX, '[scheduled', '[idle ', '[SYSTEM NOTIFICATION', '[cron', '[loop-tick', 'This session is being continued', 'Caveat: The messages below', '[Request interrupted', 'Base directory for this skill', '<command-', '<local-command', 'API Error', 'Stop hook feedback', 'UserPromptSubmit hook'];

/** Complete lines of the concatenated parts, in order. Lines that do not look like a user/assistant record are dropped WITHOUT being held in memory. A torn last line is skipped. */
export async function* nativeLines(paths: string[]): AsyncGenerator<string> {
  let buf = ''; let skipping = false;
  for (const p of paths) {
    let rs; try { rs = createReadStream(p, { encoding: 'utf8', highWaterMark: 1 << 20 }); } catch { continue; }
    try {
      for await (const chunk of rs) {
        let data = chunk as string;
        if (skipping) { const nl = data.indexOf('\n'); if (nl < 0) continue; data = data.slice(nl + 1); skipping = false; buf = ''; } else if (buf) { data = buf + data; buf = ''; }
        let from = 0;
        for (;;) {
          const nl = data.indexOf('\n', from);
          if (nl < 0) break;
          const line = data.slice(from, nl); from = nl + 1;
          if (HEAD_LOOKS_LIKE_MESSAGE.test(line.length > 700 ? line.slice(0, 700) : line)) yield line;
        }
        const rest = data.slice(from);   // the carry also crosses a part boundary: parts are one logical stream
        if (rest.length > 700 && !HEAD_LOOKS_LIKE_MESSAGE.test(rest.slice(0, 700))) skipping = true; else buf = rest;
      }
    } catch { /* unreadable part: keep what was read */ }
  }
  // a torn tail (no final newline) is left out
}

export type RecordKind = 'operator' | 'agent' | 'machine';
export interface Projected { kind: RecordKind; /** epoch ms (0 = unknown) */ ts: number; text: string }

const clean = (t: string): string => t.replace(TAGS, ' ').replace(WS, ' ').trim();
function textOfContent(content: unknown): { text: string; toolResult: boolean } {
  if (typeof content === 'string') return { text: content, toolResult: false };
  if (!Array.isArray(content)) return { text: '', toolResult: false };
  let toolResult = false; const out: string[] = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    const o = b as Record<string, unknown>;
    if (o.type === 'tool_result') toolResult = true;
    else if (o.type === 'text' && typeof o.text === 'string') out.push(o.text);
  }
  return { text: out.join('\n'), toolResult };
}
function epochOf(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string') { const n = Date.parse(v); return Number.isFinite(n) ? n : 0; }
  return 0;
}

/** Project ONE parsed record onto {operator|agent|machine, ts, text}; null = not a conversational record (or an agent-to-agent one). Reads only type/role, timestamp and text blocks. */
export function projectRecord(r: unknown): Projected | null {
  if (!r || typeof r !== 'object') return null;
  const o = r as Record<string, any>;
  const msg = o.message;
  const role = typeof o.type === 'string' ? o.type : (msg && typeof msg === 'object' && typeof msg.role === 'string' ? msg.role : undefined);
  if (role !== 'user' && role !== 'assistant') return null;
  if (o.isSidechain === true) return null;
  const content = msg && typeof msg === 'object' ? msg.content : (typeof msg === 'string' ? msg : o.content);
  const { text, toolResult } = textOfContent(content);
  const ts = epochOf(o.timestamp) || epochOf(o.timeline?.timestamp);
  if (role === 'assistant') {
    if (o.isMeta === true) return null;
    const t = text.replace(WS, ' ').trim();
    return t ? { kind: 'agent', ts, text: t } : null;
  }
  if (toolResult) return null;
  const origin = o.origin;
  if (o.isMeta === true || o.promptSource === 'system' || o.promptSource === 'sdk' || (origin && typeof origin === 'object' && origin.kind !== undefined && origin.kind !== 'human')) return { kind: 'machine', ts, text: '' };
  const t = clean(text);
  if (t.length < MIN_OPERATOR_CHARS || MACHINE_PREFIX.some((p) => t.startsWith(p)) || ts === 0) return { kind: 'machine', ts, text: '' };
  return { kind: 'operator', ts, text: t };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Turns -> documents

interface Turn { ts: number; op: string; agent: string[] }
const pad2 = (n: number): string => String(n).padStart(2, '0');
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const hhmm = (ms: number): string => { const d = new Date(ms); return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`; };
const capAgent = (t: string): string => (t.length <= AGENT_HEAD + AGENT_TAIL + 20 ? t : `${t.slice(0, AGENT_HEAD).trimEnd()} […] ${t.slice(-AGENT_TAIL).trimStart()}`);
const capOp = (t: string): string => (t.length <= OP_MAX ? t : `${t.slice(0, OP_MAX)} … [truncated ${t.length - OP_MAX} chars]`);

function renderTurn(t: Turn): string {
  const lines = [`## ${hhmm(t.ts)} UTC operator`, capOp(t.op), ''];
  if (t.agent.length) lines.push(`## ${hhmm(t.ts)} UTC agent`, capAgent(t.agent.join(' ')), '');
  return lines.join('\n');
}
const yamlQuote = (s: string): string => `"${s.replace(/\\/g, ' ').replace(/"/g, "'").replace(WS, ' ').trim()}"`;

function renderDoc(s: { harness: string; project: string; session: string }, seg: number, chunk: number, turns: Turn[]): { name: string; body: string; date: string } {
  const date = isoDay(turns[0]!.ts); const sid8 = s.session.slice(0, 8);
  const first = turns[0]!.op.replace(WS, ' ').slice(0, 120);
  const head = [
    '---',
    `name: canon-history-${s.harness}-${sid8}-seg${seg}${chunk ? `p${chunk}` : ''}`,
    `description: ${yamlQuote(`${s.harness} session ${sid8} on ${date}: ${first}`)}`,
    'metadata:', '  type: reference', '---', '',
    `# ${s.harness} session ${sid8}${s.project ? ` (${s.project})` : ''} segment ${seg}${chunk ? ` part ${chunk + 1}` : ''} — ${date} UTC`, '',
  ].join('\n');
  return { name: `${date}-${s.harness}-${sid8}-seg${String(seg).padStart(4, '0')}${chunk ? `p${chunk}` : ''}.md`, body: head + turns.map(renderTurn).join('\n'), date };
}

/** Shard directory name (`00`..`15`) for a session. */
export function historyShard(session: string): string { return pad2(createHash('md5').update(session).digest()[0]! % HISTORY_SHARDS); }

/** `<date>-<harness>-<sid8>-seg0001[p2].md` → its parts (harness may contain dashes); null for anything else. */
export function parseHistoryDocName(file: string): { date: string; harness: string; session8: string } | null {
  const m = /^(\d{4}-\d\d-\d\d)-(.+)-([0-9a-f]{8})-seg\d+(?:p\d+)?\.md$/.exec(basename(file));
  return m ? { date: m[1]!, harness: m[2]!, session8: m[3]! } : null;
}

async function turnsOfStream(s: NativeStream, cutoffMs: number): Promise<Turn[]> {
  const turns: Turn[] = []; let cur: Turn | null = null;
  for await (const line of nativeLines(s.parts.map((p) => p.path))) {
    let rec: unknown; try { rec = JSON.parse(line); } catch { continue; }
    const p = projectRecord(rec);
    if (!p) continue;
    if (p.kind === 'operator') {
      if (cutoffMs && p.ts < cutoffMs) { cur = null; continue; }
      cur = { ts: p.ts, op: p.text, agent: [] }; turns.push(cur);
    } else if (p.kind === 'machine') cur = null;
    else if (cur && (cur.agent.length === 0 || cur.agent[cur.agent.length - 1] !== p.text)) cur.agent.push(p.text);
  }
  return turns;
}

function writeIfChanged(path: string, body: string): boolean {
  try { if (readFileSync(path, 'utf8') === body) return false; } catch { /* new */ }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`; writeFileSync(tmp, body); renameSync(tmp, path);
  return true;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The incremental builder

export interface BuildHistoryOptions {
  store: string;
  outDir: string;
  /** default `<outDir>/.state` */
  stateDir?: string;
  /** skip streams whose files were last written longer ago than this, and turns older than this (default: no limit) */
  maxAgeDays?: number;
  /** stop starting new streams after this long (default 60 000); the next run resumes where this one stopped */
  budgetMs?: number;
}
export interface BuildHistoryResult {
  streams: number; read: number; unchanged: number; docs: number; bytes: number; written: number; removed: number;
  /** the budget ran out: run again to finish */
  partial: boolean;
  /** another builder holds the lock: nothing was done */
  locked: boolean;
  ms: number;
}
interface HistoryState { format: number; streams: Record<string, { sig: string; out: string[] }>; lastRun?: string }

export async function buildHistoryDocs(opts: BuildHistoryOptions): Promise<BuildHistoryResult> {
  const t0 = Date.now();
  const res: BuildHistoryResult = { streams: 0, read: 0, unchanged: 0, docs: 0, bytes: 0, written: 0, removed: 0, partial: false, locked: false, ms: 0 };
  const stateDir = opts.stateDir ?? join(opts.outDir, '.state');
  const statePath = join(stateDir, 'state.json'); const lockPath = join(stateDir, 'build.lock');
  const done = (): BuildHistoryResult => { res.ms = Date.now() - t0; return res; };
  if (!existsSync(join(opts.store, 'native'))) return done();
  try { mkdirSync(stateDir, { recursive: true }); } catch { return done(); }
  try { if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) rmSync(lockPath, { force: true }); } catch { /* none */ }
  try { writeFileSync(lockPath, String(process.pid), { flag: 'wx' }); } catch { res.locked = true; return done(); }
  try {
    let state: HistoryState = { format: HISTORY_FORMAT, streams: {} };
    try { const s = JSON.parse(readFileSync(statePath, 'utf8')) as HistoryState; if (s && s.format === HISTORY_FORMAT && s.streams) state = s; } catch { /* first run */ }
    const budget = opts.budgetMs ?? 60_000;
    const cutoff = opts.maxAgeDays && opts.maxAgeDays > 0 ? Date.now() - opts.maxAgeDays * DAY_MS : 0;
    const all = listNativeStreams(opts.store).sort((a, b) => b.mtimeMs - a.mtimeMs);
    const live = new Set<string>(); let dirty = 0;
    const save = (): void => { const tmp = `${statePath}.tmp`; writeFileSync(tmp, JSON.stringify(state)); renameSync(tmp, statePath); dirty = 0; };
    const removeOuts = (rels: string[], keep: Set<string>): void => {
      for (const rel of rels) { if (keep.has(rel)) continue; try { rmSync(join(opts.outDir, rel), { force: true }); res.removed++; } catch { /* gone */ } }
    };
    for (const s of all) {
      if (cutoff && s.mtimeMs < cutoff) continue;
      res.streams++; live.add(s.key);
      const sig = s.parts.map((p) => `${basename(p.path)}:${p.size}`).join(',');
      const old = state.streams[s.key];
      if (old && old.sig === sig) { res.unchanged++; continue; }
      if (Date.now() - t0 > budget) { res.partial = true; continue; }
      let turns: Turn[] = [];
      try { turns = await turnsOfStream(s, cutoff); } catch { /* unreadable: record as empty so it is not retried every run */ }
      res.read++;
      const outs: string[] = []; const seg = s.seg ?? 0; const shard = historyShard(s.session);
      let chunk: Turn[] = []; let bytes = 0; let idx = 0;
      const flush = (): void => {
        if (!chunk.length) return;
        const d = renderDoc(s, seg, idx++, chunk); const rel = `${shard}/${d.name}`;
        const size = Buffer.byteLength(d.body); res.docs++; res.bytes += size;
        try { if (writeIfChanged(join(opts.outDir, rel), d.body)) res.written++; outs.push(rel); } catch { /* disk full etc.: skip this doc */ }
        chunk = []; bytes = 0;
      };
      for (const t of turns) {
        const r = renderTurn(t);
        if (chunk.length && (chunk.length >= MAX_TURNS_PER_DOC || bytes + r.length > MAX_BYTES_PER_DOC)) flush();
        chunk.push(t); bytes += r.length;
      }
      flush();
      if (old) removeOuts(old.out, new Set(outs));
      state.streams[s.key] = { sig, out: outs };
      if (++dirty >= 25) save();
    }
    if (!res.partial && !cutoff) {   // a complete, un-aged pass: streams that left the store take their docs with them
      for (const k of Object.keys(state.streams)) if (!live.has(k)) { removeOuts(state.streams[k]!.out, new Set()); delete state.streams[k]; dirty++; }
    }
    state.lastRun = new Date().toISOString();
    save();
  } finally { try { rmSync(lockPath, { force: true }); } catch { /* gone */ } }
  return done();
}

/** `$XDG_CACHE_HOME|~/.cache` + `/nexus-canon/history` — where history docs go unless told otherwise. */
export function defaultHistoryDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CACHE_HOME?.trim() || join(homedir(), '.cache'), 'nexus-canon', 'history');
}
