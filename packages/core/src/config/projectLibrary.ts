/**
 * The AUTOMATIC PROJECT LIBRARY (operator 2026-12-10, mode `NEXUS_LIBRARIAN=auto`): first contact with a directory builds a searchable DOCUMENT library for it
 * through the optional @nexus-cortex/librarian package, keeps it fresh, tells the user once, and hands the agent a queryable surface (the tool, one pointer line in
 * the generated CORTEX.md, one cited pointer per prompt through the existing per-prompt recall).
 *
 * Everything here is library-first (the TUIs only display) and talks to the package ONLY through the in-process MCP server the orchestrator already connects
 * (an injected `LibraryCaller`) — core never imports the optional package. DARK: `on` keeps today's behaviour exactly, unset/other = nothing; the gates below make
 * every automatic path silent (no MCP call, no state file, no event) outside `auto` + a main interactive session.
 *
 * Rules (each is a test):
 *  - the ONLY automatic corpus_add is `runProjectLibraryAuto` below, called with the session's working directory — never a model-supplied path, never `force`,
 *    never `project: true` (nothing is written inside the user's project), never `everywhere`;
 *  - the package's refusals (home directory, system directory, filesystem root, over the cap, read-only) are respected: the reason is remembered, nothing is retried;
 *  - a per-directory result is remembered in <cortex home>/.cortex/project-library.json (NOT in the project), so a directory is not scanned again every session.
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { agentDepth } from '../orchestrator/toolAllowlist.js';
import { resolveLibrarian, type LibrarianSurface } from './localLibrarian.js';

export const LIBRARY_STATE_FILE = 'project-library.json';
/** A directory needs at least this many indexable documents to get an automatic library. */
export const MIN_DOCUMENTS = 3;
/** A directory that was too small is looked at again after this long (it may have grown); every other remembered result stays until `cortex librarian forget`. */
export const TOO_SMALL_RETRY_MS = 7 * 24 * 3_600_000;
/** The incremental refresh at session start is time-boxed (the work finishes in the background anyway). */
export const REFRESH_TIMEOUT_MS = 30_000;
const LIST_TIMEOUT_MS = 10_000;
/** The surfaces a person sits at (core OrchestratorConfig.surface): the two TUIs. The server (`cortexserver`), `cortex agent` one-shots, the bench adapter and sub-agents never set one of these. */
export const INTERACTIVE_SURFACES: readonly string[] = ['fuzzycortex', 'neoncortex'];
export const LIBRARIAN_SERVER = 'nexus-librarian';
const BUILTIN_DOCS_ID = 'cortex-docs';

// ---------------------------------------------------------------------------------------------------------------------------------
// calling the in-process librarian server
// ---------------------------------------------------------------------------------------------------------------------------------
export interface LibraryToolResult { text: string; isError: boolean }
/** One tool call on the in-process `nexus-librarian` server. Never throws. */
export type LibraryCaller = (tool: string, args: Record<string, unknown>) => Promise<LibraryToolResult>;
interface ToolCallingManager { callTool(server: string, tool: string, args: Record<string, unknown>, meta?: Record<string, unknown>): Promise<any> }

/** A LibraryCaller over the orchestrator's MCP manager (the same `callTool` the tool loop uses). */
export function mcpLibraryCaller(mgr: ToolCallingManager, server: string = LIBRARIAN_SERVER): LibraryCaller {
  return async (tool, args) => {
    try {
      const r = await mgr.callTool(server, tool, args);
      const content: unknown[] = Array.isArray(r?.content) ? r.content : [];
      const text = content.map((b) => (b && typeof b === 'object' && (b as { type?: string }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : '')).filter(Boolean).join('\n');
      return { text, isError: !!r?.isError };
    } catch (e) { return { text: String((e as Error)?.message ?? e), isError: true }; }
  };
}

type Boxed<T> = { timedOut: true } | { timedOut: false; value: T };
async function boxed<T>(p: Promise<T>, ms: number): Promise<Boxed<T>> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([p.then((value) => ({ timedOut: false as const, value })), new Promise<Boxed<T>>((res) => { timer = setTimeout(() => res({ timedOut: true }), ms); })]); }
  finally { if (timer) clearTimeout(timer); }
}
const parseJson = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };

interface ListedCorpus { id: string; builtin?: boolean; root?: string; paths?: string[]; inScope?: boolean }
function asList(v: unknown): ListedCorpus[] | null {
  if (!Array.isArray(v)) return null;
  return v.filter((x): x is ListedCorpus => !!x && typeof x === 'object' && typeof (x as { id?: unknown }).id === 'string');
}

// ---------------------------------------------------------------------------------------------------------------------------------
// paths + the remembered per-directory state
// ---------------------------------------------------------------------------------------------------------------------------------
const homeOf = (env: NodeJS.ProcessEnv): string => env.CORTEX_HOME || env.HOME || os.homedir();
const realOr = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
function isInside(outer: string, inner: string): boolean { const rel = path.relative(outer, inner); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); }
/** The key a directory is remembered under: its real path. */
export const libraryDirKey = (dir: string): string => realOr(dir);
/** A short hash of the real path: what the decision events carry instead of any path text. */
export const libraryDirHash = (dir: string): string => crypto.createHash('sha256').update(libraryDirKey(dir)).digest('hex').slice(0, 12);
export const libraryStatePath = (env: NodeJS.ProcessEnv = process.env): string => path.join(homeOf(env), '.cortex', LIBRARY_STATE_FILE);

export type DirLibraryState = 'added' | 'declined' | 'too-large' | 'refused' | 'too-small';
export interface DirLibraryRecord { state: DirLibraryState; id?: string; /** ISO time the result was recorded */ at: string; counts: { files: number; chunks: number; bytes: number }; reason?: string }
export interface LibraryStateFile { version: 1; dirs: Record<string, DirLibraryRecord> }
const STATES: readonly string[] = ['added', 'declined', 'too-large', 'refused', 'too-small'];

export function readLibraryState(env: NodeJS.ProcessEnv = process.env): LibraryStateFile {
  try {
    const v = JSON.parse(fs.readFileSync(libraryStatePath(env), 'utf8')) as Partial<LibraryStateFile>;
    const dirs: Record<string, DirLibraryRecord> = {};
    if (v && typeof v === 'object' && v.dirs && typeof v.dirs === 'object') {
      for (const [k, r] of Object.entries(v.dirs)) {
        if (r && typeof r === 'object' && STATES.includes((r as DirLibraryRecord).state) && typeof (r as DirLibraryRecord).at === 'string') dirs[k] = r as DirLibraryRecord;
      }
    }
    return { version: 1, dirs };
  } catch { return { version: 1, dirs: {} }; }
}
function writeLibraryState(env: NodeJS.ProcessEnv, st: LibraryStateFile): boolean {
  try {
    const file = libraryStatePath(env); fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(tmp, JSON.stringify(st, null, 2) + '\n'); fs.renameSync(tmp, file); return true;
  } catch { return false; }
}
/** What is remembered for a directory, or undefined. */
export function libraryStateFor(dir: string, env: NodeJS.ProcessEnv = process.env): DirLibraryRecord | undefined { return readLibraryState(env).dirs[libraryDirKey(dir)]; }
/** `cortex librarian forget <dir>`: clear what is remembered so automatic mode may try again. True when something was cleared. */
export function forgetLibraryDir(dir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const st = readLibraryState(env); const k = libraryDirKey(dir);
  if (!(k in st.dirs)) return false;
  delete st.dirs[k]; return writeLibraryState(env, st);
}
function remember(env: NodeJS.ProcessEnv, dir: string, rec: DirLibraryRecord): void {
  const st = readLibraryState(env); st.dirs[libraryDirKey(dir)] = rec; writeLibraryState(env, st);
}

// ---------------------------------------------------------------------------------------------------------------------------------
// the gate: when the automatic behaviours may run at all
// ---------------------------------------------------------------------------------------------------------------------------------
export type AutoGate = { ok: true } | { ok: false; reason: 'mode-off' | 'mode-on' | 'not-using' | 'sub-agent' | 'scheduled' | 'not-interactive' };
export interface AutoGateInput {
  env?: NodeJS.ProcessEnv;
  /** OrchestratorConfig.surface ?? CORTEX_SURFACE */
  surface?: string;
  /** how the session started (createSession `source`): a scheduled session is never interactive */
  source?: string | null;
  /** is a person at a terminal (default: stdin AND stdout are TTYs) */
  isTTY?: boolean;
  /** test seam: the resolved surface */
  resolved?: Pick<LibrarianSurface, 'on' | 'using'> & { mode?: LibrarianSurface['mode'] };
}
/**
 * Mode `auto` only; a MAIN session only (never a sub-agent: CORTEX_SUBAGENT=1 or CORTEX_AGENT_DEPTH > 0); and only where a person sits at the terminal:
 * the surface is one of the two TUIs (fuzzycortex / neoncortex — the signal `resolveInitialApprovalMode` and the per-surface config already use; the server,
 * `cortex agent` one-shots and the bench adapter never carry it) AND stdin/stdout are TTYs AND the session is not a scheduled one.
 * Any "no" is silent for the caller: no MCP call, no state file, no event.
 */
export function projectLibraryAutoGate(i: AutoGateInput = {}): AutoGate {
  const env = i.env ?? process.env;
  const r = i.resolved ?? resolveLibrarian(env);
  const mode = r.mode ?? (r.on ? 'on' : 'off');
  if (mode !== 'auto') return { ok: false, reason: mode === 'on' ? 'mode-on' : 'mode-off' };
  if (!r.using) return { ok: false, reason: 'not-using' };
  if (env.CORTEX_SUBAGENT === '1' || agentDepth(env) > 0) return { ok: false, reason: 'sub-agent' };
  if (i.source === 'schedule') return { ok: false, reason: 'scheduled' };
  const surface = i.surface ?? env.CORTEX_SURFACE;
  const tty = i.isTTY ?? !!(process.stdin.isTTY && process.stdout.isTTY);
  if (!surface || !INTERACTIVE_SURFACES.includes(surface) || !tty) return { ok: false, reason: 'not-interactive' };
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// B: build + refresh
// ---------------------------------------------------------------------------------------------------------------------------------
export interface LibraryAutoOutcome {
  action: 'added' | 'refreshed' | 'skipped';
  reason: string; files: number; ms: number;
  /** the corpus id when one was added / refreshed */
  id?: string;
  /** the ONE line shown to the user (first time only: a library was created, or the folder was over the cap) */
  notice?: string;
}
export interface LibraryAutoOptions { cwd: string; call: LibraryCaller; env?: NodeJS.ProcessEnv; now?: () => number; refreshTimeoutMs?: number }

export const addedNotice = (files: number, id: string): string => `Library ready for this folder: ${files} document${files === 1 ? '' : 's'} indexed (docs only, nothing written here). Ask with /ask; remove with: cortex librarian remove ${id}`;
export const tooLargeNotice = (): string => 'This folder holds more documents than the automatic library takes (over its size limit), so none were indexed. To index one part of it: cortex librarian add <sub-folder>';

function classifyFailure(text: string): { kind: 'refused' | 'read-only' | 'already-added' | 'too-large' | 'too-small' | 'error'; reason: string } {
  if (/^Refusing\b/i.test(text)) return { kind: 'refused', reason: 'refused-path' };
  if (/read-only/i.test(text)) return { kind: 'read-only', reason: 'read-only' };
  if (/already set up/i.test(text)) return { kind: 'already-added', reason: 'already-added' };
  if (/over the limit/i.test(text)) return { kind: 'too-large', reason: 'too-large' };
  if (/holds no .* files that can be indexed/i.test(text)) return { kind: 'too-small', reason: 'too-small' };
  return { kind: 'error', reason: 'error' };
}
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * The automatic library for ONE directory (the session's working directory). Never throws. See the module header for the rules; the order is:
 * a registered corpus whose root contains the directory short-circuits to an incremental refresh; else a remembered result stops everything; else a dry run
 * decides (within the caps and >= MIN_DOCUMENTS files) before the one real add.
 */
export async function runProjectLibraryAuto(o: LibraryAutoOptions): Promise<LibraryAutoOutcome> {
  const env = o.env ?? process.env; const clock = o.now ?? Date.now; const t0 = clock();
  const out = (action: LibraryAutoOutcome['action'], reason: string, x: { files?: number; id?: string; notice?: string } = {}): LibraryAutoOutcome => ({ action, reason, files: x.files ?? 0, ms: clock() - t0, ...(x.id ? { id: x.id } : {}), ...(x.notice ? { notice: x.notice } : {}) });
  try {
    const here = libraryDirKey(o.cwd);
    const listed = await boxed(o.call('corpus_list', { cwd: here }), LIST_TIMEOUT_MS);
    const corpora = !listed.timedOut && !listed.value.isError ? asList(parseJson(listed.value.text)) : null;
    if (!corpora) return out('skipped', listed.timedOut ? 'list-timeout' : 'list-failed');
    const existing = corpora.filter((c) => !c.builtin && c.id !== BUILTIN_DOCS_ID && typeof c.root === 'string' && c.root && isInside(realOr(c.root), here));

    // 3. a corpus already covers this directory: keep it fresh (incremental, time-boxed, failures recorded never shown)
    if (existing.length) {
      let files = 0; let failure: string | undefined;
      for (const c of existing) {
        const r = await boxed(o.call('corpus_refresh', { id: c.id }), o.refreshTimeoutMs ?? REFRESH_TIMEOUT_MS);
        if (r.timedOut) { failure ??= 'refresh-timeout'; continue; }
        if (r.value.isError) { failure ??= `refresh-${classifyFailure(r.value.text).kind}`; continue; }
        const rows = (parseJson(r.value.text) as { refreshed?: Array<{ files?: unknown; error?: unknown }> } | undefined)?.refreshed;
        const row = Array.isArray(rows) ? rows[0] : undefined;
        if (row?.error) { failure ??= 'refresh-error'; continue; }
        const n = num(row?.files); files += n;
        const st = readLibraryState(env); const rec = st.dirs[here];
        if (rec && rec.state === 'added' && rec.id === c.id && n > 0) { rec.counts = { ...rec.counts, files: n }; writeLibraryState(env, st); }
      }
      return failure && !files ? out('skipped', failure, { id: existing[0]!.id }) : out('refreshed', failure ?? 'incremental', { files, id: existing[0]!.id });
    }

    // 2. the remembered result for this directory
    const st = readLibraryState(env); const rec = st.dirs[here];
    if (rec) {
      if (rec.state === 'added') {   // it was added and is gone now: the user removed it — respect that, never re-add on our own
        remember(env, o.cwd, { ...rec, state: 'declined', at: new Date(clock()).toISOString(), reason: 'removed' });
        return out('skipped', 'declined');
      }
      if (rec.state === 'too-small' && clock() - Date.parse(rec.at) >= TOO_SMALL_RETRY_MS) { /* look again: it may have grown */ }
      else return out('skipped', rec.state);
    }

    // 1. preview, then the one real add — the working directory only
    const noteFailure = (text: string, counts = { files: 0, chunks: 0, bytes: 0 }): LibraryAutoOutcome => {
      const f = classifyFailure(text);
      if (f.kind === 'refused' || f.kind === 'too-large' || f.kind === 'too-small') {
        remember(env, o.cwd, { state: f.kind, at: new Date(clock()).toISOString(), counts, reason: f.reason });
        return out('skipped', f.reason, f.kind === 'too-large' ? { notice: tooLargeNotice() } : {});
      }
      return out('skipped', f.reason);   // read-only / already-added / anything else: transient or not ours to remember
    };
    const dry = await o.call('corpus_add', { path: here, dry_run: true });
    if (dry.isError) return noteFailure(dry.text);
    const pre = parseJson(dry.text) as { files?: unknown; chunks?: unknown; bytes?: unknown; overCap?: unknown } | undefined;
    if (!pre || typeof pre !== 'object') return out('skipped', 'preview-unreadable');
    const counts = { files: num(pre.files), chunks: num(pre.chunks), bytes: num(pre.bytes) };
    if (pre.overCap) { remember(env, o.cwd, { state: 'too-large', at: new Date(clock()).toISOString(), counts, reason: 'too-large' }); return out('skipped', 'too-large', { files: counts.files, notice: tooLargeNotice() }); }
    if (counts.files < MIN_DOCUMENTS) { remember(env, o.cwd, { state: 'too-small', at: new Date(clock()).toISOString(), counts, reason: 'too-small' }); return out('skipped', 'too-small', { files: counts.files }); }
    const real = await o.call('corpus_add', { path: here });
    if (real.isError) return noteFailure(real.text, counts);
    const done = parseJson(real.text) as { id?: unknown; files?: unknown; chunks?: unknown; bytes?: unknown } | undefined;
    const id = typeof done?.id === 'string' ? done.id : undefined;
    if (!id) return out('skipped', 'add-unreadable');
    const final = { files: num(done?.files) || counts.files, chunks: num(done?.chunks) || counts.chunks, bytes: num(done?.bytes) || counts.bytes };
    remember(env, o.cwd, { state: 'added', id, at: new Date(clock()).toISOString(), counts: final });
    return out('added', 'created', { files: final.files, id, notice: addedNotice(final.files, id) });
  } catch { return out('skipped', 'error'); }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// C.1: the one pointer section for the generated CORTEX.md
// ---------------------------------------------------------------------------------------------------------------------------------
interface ScopedCorpus { id: string; root?: string; everywhere?: boolean }
/**
 * The set-up corpora that answer from `cwd`, read straight from the registry files the package reads (~/.cortex/corpora.json < <cwd>/.cortex/corpora.json <
 * $LIBRARIAN_CONFIG, later wins by id) — a mirror of the package's resolveScope rule 2 (a corpus with a root whose directory contains cwd; a corpus without a
 * root; an `everywhere` corpus), the built-in docs excluded. Kept in step by a parity test against the real package. Never throws.
 */
export function scopedLibraryCorpora(cwd: string, env: NodeJS.ProcessEnv = process.env): ScopedCorpus[] {
  const byId = new Map<string, ScopedCorpus>();
  const files = [path.join(homeOf(env), '.cortex', 'corpora.json'), path.join(cwd, '.cortex', 'corpora.json'), ...(env.LIBRARIAN_CONFIG ? [env.LIBRARIAN_CONFIG] : [])];
  for (const f of files) {
    let doc: { corpora?: unknown[] } | undefined;
    try { doc = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    for (const c of Array.isArray(doc?.corpora) ? doc!.corpora! : []) {
      const x = c as { id?: unknown; paths?: unknown; root?: unknown; everywhere?: unknown; builtin?: unknown };
      if (!x || typeof x.id !== 'string' || !Array.isArray(x.paths)) continue;
      byId.set(x.id, { id: x.id, ...(typeof x.root === 'string' && x.root ? { root: path.resolve(path.dirname(f), x.root) } : {}), ...(x.everywhere === true ? { everywhere: true } : {}) });
    }
  }
  const here = realOr(cwd);
  return [...byId.values()].filter((c) => c.id !== BUILTIN_DOCS_ID && (!c.root || c.everywhere || isInside(realOr(c.root), here)));
}

/** The exact section text. `documents` only when every corpus' count is known. */
export function librarySectionText(ids: string[], documents?: number, dataSources?: string[]): string {
  const what = ids.map((i) => `\`${i}\``).join(', ') + (documents !== undefined ? `, ${documents} document${documents === 1 ? '' : 's'}` : '');
  const lines = ['## Library', '', `This project has a searchable document library (${what}). Use the \`${LIBRARIAN_SERVER}__corpus_search\` tool for questions about the project's documents; the user can ask with \`/ask\`.`];
  if (dataSources?.length) lines.push(`Data sources found here (not connected): ${dataSources.join(', ')}`);
  return lines.join('\n');
}

/**
 * The `## Library` section for the generated CORTEX.md, or null (= the generated output is exactly what it was before): the librarian surface is on or auto AND the
 * package is usable AND at least one set-up corpus is in scope for `cwd`. No document content, no paths. `dataSources` (the names found by the ontology surface's
 * data_detect, already formatted) rides in the same section.
 */
export function projectLibrarySection(cwd: string, o: { env?: NodeJS.ProcessEnv; dataSources?: string[]; resolved?: Pick<LibrarianSurface, 'using'> } = {}): string | null {
  const env = o.env ?? process.env;
  try {
    const r = o.resolved ?? resolveLibrarian(env);
    if (!r.using) return null;
    const corpora = scopedLibraryCorpora(cwd, env);
    if (!corpora.length) return null;
    const rec = libraryStateFor(cwd, env);
    const counts = corpora.length === 1 && rec?.state === 'added' && rec.id === corpora[0]!.id ? rec.counts.files : undefined;
    return librarySectionText(corpora.map((c) => c.id), counts && counts > 0 ? counts : undefined, o.dataSources);
  } catch { return null; }
}

const ORIENT_BEGIN = '<!-- orient:auto:begin -->';
const ORIENT_END = '<!-- orient:auto:end -->';
/**
 * What the orient script's machine-authored block (docs/prompts/orient-scaffold.sh, between the orient:auto markers of the CORTEX.md it renders) already says about
 * this folder: a `## Library` section (a registered document library covers it) and / or a `## Data` section (a connected data source). The mechanical block OWNS
 * those two facts; the scan prompt below must not state them a second time. Pure; a missing file, no markers or no such section = false.
 */
export function orientMachineFacts(cortexMd: string | undefined): { library: boolean; data: boolean } {
  if (!cortexMd) return { library: false, data: false };
  const b = cortexMd.indexOf(ORIENT_BEGIN); const e = b < 0 ? -1 : cortexMd.indexOf(ORIENT_END, b);
  if (b < 0 || e < 0) return { library: false, data: false };
  const block = cortexMd.slice(b, e);
  return { library: /^## Library\s*$/m.test(block), data: /^## Data\s*$/m.test(block) };
}

/**
 * Reconcile the scan prompt's section with the orient block: when the mechanical block already carries the library fact, the model-facing `## Library` section is
 * dropped (one writer per fact). The one line of it that is NOT the library fact — "Data sources found here (not connected)", what the ontology detect saw — stays,
 * under its own heading, so nothing the earlier section carried is lost. Otherwise (no block, or a block without the fact) the section is returned unchanged.
 */
export function reconcileLibrarySection(section: string | null, existingCortexMd: string | undefined): string | null {
  if (!section || !orientMachineFacts(existingCortexMd).library) return section;
  const found = section.split('\n').find((l) => l.startsWith('Data sources found here (not connected):'));
  return found ? `## Data sources\n\n${found}` : null;
}

/** "Data sources found here (not connected)" entries from the ontology server's data_detect output: kind + relative path, never a value. */
export function dataSourceNames(detectText: string, max = 5): string[] {
  const v = parseJson(detectText) as { candidates?: Array<{ kind?: unknown; path?: unknown }> } | undefined;
  const out: string[] = [];
  for (const c of Array.isArray(v?.candidates) ? v!.candidates! : []) {
    if (typeof c?.kind !== 'string' || typeof c?.path !== 'string') continue;
    const name = `${c.kind} ${c.path}`.replace(/[\r\n`]/g, ' ').slice(0, 120);
    if (!out.includes(name)) out.push(name);
    if (out.length >= max) break;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// C.2: the recall slot
// ---------------------------------------------------------------------------------------------------------------------------------
export interface LibrarySlotHit { corpus: string; /** relative to the corpus root */ file: string; heading: string; start: number; end: number; passage: string; /** the corpus root, when the list gave exactly one */ root?: string }
export interface LibrarySlotOutcome { hits: LibrarySlotHit[]; ms: number; /** a corpus_search was sent */ asked: boolean; skipped?: string }
export const LIBRARY_SLOT_TIMEOUT_MS = 800;
export const librarySlotTimeoutMs = (env: NodeJS.ProcessEnv = process.env): number => { const n = Number(env.CORTEX_RECALL_LIBRARY_TIMEOUT_MS); return Number.isFinite(n) && n >= 1 ? Math.floor(n) : LIBRARY_SLOT_TIMEOUT_MS; };

/**
 * A guard for the slot's one known weakness: the package's corpus_search is SYNCHRONOUS (it spawns sgrep with execFileSync, up to 8 s on a cold index), so the time box
 * cannot interrupt it — it can only notice afterwards. A call that took longer than the box is a strike: the next SLOT_PAUSE_PROMPTS prompts skip the slot, and a second
 * strike switches it off for the session (a cold index finishes building; one that cannot would otherwise stall every prompt).
 */
export const SLOT_PAUSE_PROMPTS = 3;
export const SLOT_MAX_STRIKES = 2;
export class LibrarySlotGuard {
  strikes = 0; private pause = 0;
  /** null = go ahead; otherwise the reason this prompt skips the slot. */
  allow(): string | null {
    if (this.strikes >= SLOT_MAX_STRIKES) return 'slow-disabled';
    if (this.pause > 0) { this.pause--; return 'slow-pause'; }
    return null;
  }
  record(ms: number, timeoutMs: number): void { if (ms > timeoutMs) { this.strikes++; this.pause = SLOT_PAUSE_PROMPTS; } }
}

/** The nexus-cortex repo itself (its own docs are the built-in corpus): a package.json named nexus-cortex / nexus-cortex-monorepo at or above `dir`. */
export function isNexusCortexRepo(dir: string): boolean {
  let d = realOr(dir);
  for (let i = 0; i < 6; i++) {
    try { const n = (JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')) as { name?: unknown }).name; if (n === 'nexus-cortex' || n === 'nexus-cortex-monorepo') return true; } catch { /* keep walking */ }
    const up = path.dirname(d); if (up === d) break; d = up;
  }
  return false;
}

/**
 * Ask the library for passages for one prompt: `corpus_list {cwd}` (which corpora are in scope), then `corpus_search {query, k: 3, cwd}`, all inside ONE hard time box.
 * Only user corpora in directory scope count; the built-in cortex-docs corpus only when the directory is the nexus-cortex repo itself. No floor is applied here —
 * the librarian's own floors decide relevance (its fused scores are not comparable with recall's). Never throws.
 */
export async function librarySlotSearch(o: { query: string; cwd: string; call: LibraryCaller; timeoutMs?: number; env?: NodeJS.ProcessEnv; nexusRepo?: boolean }): Promise<LibrarySlotOutcome> {
  const t0 = Date.now(); let asked = false;
  const run = async (): Promise<{ hits: LibrarySlotHit[]; skipped?: string }> => {
    const listed = await o.call('corpus_list', { cwd: o.cwd });
    const list = listed.isError ? null : asList(parseJson(listed.text));
    if (!list) return { hits: [], skipped: 'list-failed' };
    let allowed = list.filter((c) => !c.builtin && c.id !== BUILTIN_DOCS_ID && c.inScope !== false);
    if (!allowed.length && (o.nexusRepo ?? isNexusCortexRepo(o.cwd))) allowed = list.filter((c) => c.inScope !== false);
    if (!allowed.length) return { hits: [], skipped: 'no-corpus' };
    asked = true;
    // lexical: the per-prompt slot must never wait on the semantic leg (the package runs sgrep synchronously; a cold index took ~1 s for 5 files).
    // Words-only is precise and returns in milliseconds; `/ask` and the agent's own corpus_search calls keep the semantic leg.
    const r = await o.call('corpus_search', { query: o.query, k: 3, cwd: o.cwd, lexical: true });
    if (r.isError) return { hits: [], skipped: 'error' };
    // package 0.1.0 returned the hit rows as the array itself; 0.1.1+ returns { searched, notSearched, note?, hits } — both are read
    const parsed = parseJson(r.text);
    const rows = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { hits?: unknown }).hits)) ? (parsed as { hits: unknown[] }).hits : null;
    if (!rows) return { hits: [], skipped: 'error' };
    const byId = new Map(allowed.map((c) => [c.id, c]));
    const hits: LibrarySlotHit[] = [];
    for (const x of rows) {
      const row = x as { corpus?: unknown; file?: unknown; heading?: unknown; lines?: unknown; passage?: unknown };
      if (typeof row?.corpus !== 'string' || typeof row.file !== 'string' || !byId.has(row.corpus)) continue;
      const m = /^(\d+)-(\d+)$/.exec(String(row.lines ?? ''));
      const c = byId.get(row.corpus)!;
      hits.push({ corpus: row.corpus, file: row.file, heading: typeof row.heading === 'string' ? row.heading : '', start: m ? Number(m[1]) : 0, end: m ? Number(m[2]) : 0, passage: typeof row.passage === 'string' ? row.passage : '', ...(c.paths?.length === 1 && c.paths[0] ? { root: c.paths[0] } : {}) });
    }
    return { hits };
  };
  try {
    const r = await boxed(run(), o.timeoutMs ?? librarySlotTimeoutMs(o.env));
    if (r.timedOut) return { hits: [], ms: Date.now() - t0, asked, skipped: 'timeout' };
    return { hits: r.value.hits, ms: Date.now() - t0, asked, ...(r.value.skipped ? { skipped: r.value.skipped } : {}) };
  } catch { return { hits: [], ms: Date.now() - t0, asked, skipped: 'error' }; }
}
