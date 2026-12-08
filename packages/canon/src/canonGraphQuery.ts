/**
 * READ-ONLY queries over a canon store's knowledge graphs: `who` / `related` / `timeline` on the session -> file `touched` edges of every
 * `projects/<id>/graph.json`. Nothing here generates, rewrites or caches a graph (that is `canon graph`, on the machine that owns the store):
 * a graph missing from the working tree (sparse checkout) is read from the git objects with `git show HEAD:projects/<id>/graph.json`.
 */
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { listNativeStreams, type NativeStream } from './canonHistory.js';

/** A session touching more files than this (a repo-wide sweep) is left out of co-touch counts: it relates everything to everything. */
export const MEGA_SESSION_FILES = 400;

export interface GraphIndex {
  /** graph id -> where it was read from */
  graphs: Record<string, 'tree' | 'git'>;
  files: string[];
  /** session uuid -> project (graph) id */
  project: Map<string, string>;
  /** session uuid -> (file index -> weight) */
  edges: Map<string, Map<number, number>>;
}

function git(store: string, args: string[]): string | null {
  const r = spawnSync('git', ['-C', store, ...args], { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 });
  return r.error || r.status !== 0 ? null : r.stdout;
}

/** Graph ids: directories under projects/ in the working tree, plus those in the HEAD tree. */
export function graphIds(store: string): string[] {
  const ids = new Set<string>();
  try { for (const e of readdirSync(join(store, 'projects'), { withFileTypes: true })) if (e.isDirectory()) ids.add(e.name); } catch { /* none */ }
  const lt = git(store, ['ls-tree', '-d', '--name-only', 'HEAD', 'projects/']);
  if (lt) for (const l of lt.split('\n')) if (l.startsWith('projects/')) ids.add(l.slice('projects/'.length));
  return [...ids].sort();
}

/** Blob id of every `projects/<id>/graph.json` in the HEAD tree (one git call). */
function graphBlobIds(store: string): Map<string, string> {
  const out = new Map<string, string>();
  const lt = git(store, ['ls-tree', '-r', 'HEAD', 'projects/']);
  if (lt) for (const l of lt.split('\n')) { const m = /^\d+ blob ([0-9a-f]{40,64})\tprojects\/([^/]+)\/graph\.json$/.exec(l); if (m) out.set(m[2]!, m[1]!); }
  return out;
}

/** Where graphs read out of git objects are kept between calls (content-addressed by blob id, so a changed graph is simply a new file). */
export function graphBlobCacheDir(): string { return join(process.env.CANON_GRAPH_CACHE_DIR || join(homedir(), '.cache', 'nexus-canon', 'graph-blobs')); }

/**
 * A graph that is not in the working tree (sparse checkout): from the blob cache when this exact blob was read before, else `git show` once and
 * cached. Field 12-08: 34 graphs answered from git objects on every call made `who` take 40 s on a sparse store (1.4 s with graphs on disk).
 */
function graphFromGit(store: string, id: string, blobs: Map<string, string>): string | null {
  const sha = blobs.get(id);
  const dir = graphBlobCacheDir(); const file = sha ? join(dir, `${sha}.json`) : null;
  if (file) { try { return readFileSync(file, 'utf8'); } catch { /* not cached yet */ } }
  const raw = git(store, ['show', `HEAD:projects/${id}/graph.json`]);
  if (raw && file) { try { mkdirSync(dir, { recursive: true }); const tmp = `${file}.${process.pid}.tmp`; writeFileSync(tmp, raw); renameSync(tmp, file); } catch { /* cache is best effort */ } }
  return raw;
}

export function loadGraphIndex(store: string): GraphIndex {
  const ix: GraphIndex = { graphs: {}, files: [], project: new Map(), edges: new Map() };
  const fidx = new Map<string, number>();
  const blobs = graphBlobIds(store);
  for (const id of graphIds(store)) {
    let raw: string | null = null; let from: 'tree' | 'git' = 'tree';
    try { raw = readFileSync(join(store, 'projects', id, 'graph.json'), 'utf8'); } catch { /* not in the working tree */ }
    if (raw === null) { raw = graphFromGit(store, id, blobs); from = 'git'; }
    if (!raw || !raw.trim()) continue;
    let g: any; try { g = JSON.parse(raw); } catch { continue; }
    ix.graphs[id] = from;
    for (const l of Array.isArray(g?.links) ? g.links : []) {
      if (!l || typeof l.source !== 'string' || typeof l.target !== 'string') continue;
      if (l.relation === 'contains' && l.source.startsWith('proj:') && l.target.startsWith('sess:')) { const u = l.target.slice(5); if (!ix.project.has(u)) ix.project.set(u, id); continue; }
      if (l.relation !== 'touched' || !l.source.startsWith('sess:') || !l.target.startsWith('file:')) continue;
      const u = l.source.slice(5); const f = l.target.slice(5);
      let i = fidx.get(f); if (i === undefined) { i = ix.files.length; fidx.set(f, i); ix.files.push(f); }
      let e = ix.edges.get(u); if (!e) { e = new Map(); ix.edges.set(u, e); }
      const w = Number(l.weight) || 1; if ((e.get(i) ?? 0) < w) e.set(i, w);
      if (!ix.project.has(u)) ix.project.set(u, id);
    }
  }
  // Drop cached blobs no graph points at any more (a regenerated graph has a new blob id).
  try { const live = new Set([...blobs.values()].map((x) => `${x}.json`)); for (const f of readdirSync(graphBlobCacheDir())) if (f.endsWith('.json') && !live.has(f)) rmSync(join(graphBlobCacheDir(), f), { force: true }); } catch { /* no cache dir */ }
  return ix;
}

// ---- session dates: read from the transcript itself (first / last record timestamp), when this machine holds it ------------------------------

const TS = /"timestamp"\s*:\s*"([^"]+)"/g;
function edgeTimestamps(path: string, size: number, atEnd: boolean): number[] {
  const len = Math.min(size, 65536); if (len <= 0) return [];
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r'); const buf = Buffer.alloc(len);
    const n = readSync(fd, buf, 0, len, atEnd ? size - len : 0);
    const out: number[] = []; const s = buf.toString('utf8', 0, n); TS.lastIndex = 0; let m: RegExpExecArray | null;
    while ((m = TS.exec(s))) { const t = Date.parse(m[1]!); if (Number.isFinite(t)) out.push(t); }
    return out;
  } catch { return []; } finally { if (fd !== null) try { closeSync(fd); } catch { /* closed */ } }
}
export interface SessionSpan { first: string; last: string }
export function sessionSpan(streams: NativeStream[]): SessionSpan | null {
  let lo = Infinity; let hi = -Infinity;
  for (const s of streams) {
    const f = s.parts[0]; const l = s.parts[s.parts.length - 1]; if (!f || !l) continue;
    for (const t of edgeTimestamps(f.path, f.size, false)) { lo = Math.min(lo, t); hi = Math.max(hi, t); }
    for (const t of edgeTimestamps(l.path, l.size, true)) { lo = Math.min(lo, t); hi = Math.max(hi, t); }
  }
  return Number.isFinite(lo) ? { first: new Date(lo).toISOString().slice(0, 10), last: new Date(hi).toISOString().slice(0, 10) } : null;
}

export interface GraphQueryEnv {
  index: GraphIndex;
  /** session uuid -> its native streams on this machine */
  native: Map<string, NativeStream[]>;
}
export function openGraphQuery(store: string): GraphQueryEnv | null {
  if (!existsSync(store)) return null;
  const index = loadGraphIndex(store);
  if (!Object.keys(index.graphs).length) return null;
  const native = new Map<string, NativeStream[]>();
  for (const s of listNativeStreams(store)) { const a = native.get(s.session); if (a) a.push(s); else native.set(s.session, [s]); }
  return { index, native };
}

const matchFiles = (ix: GraphIndex, sub: string): Set<number> => { const q = sub.toLowerCase(); const out = new Set<number>(); ix.files.forEach((f, i) => { if (f.toLowerCase().includes(q)) out.add(i); }); return out; };

export interface WhoRow { session: string; project: string; harness: string; files: number; first: string; last: string; transcript: boolean }
export interface WhoResult { matchedFiles: number; sessions: number; rows: WhoRow[] }
export function graphWho(q: GraphQueryEnv, sub: string, n = 15): WhoResult {
  const ids = matchFiles(q.index, sub); const rows: WhoRow[] = [];
  for (const [u, es] of q.index.edges) {
    let k = 0; for (const i of es.keys()) if (ids.has(i)) k++;
    if (!k) continue;
    const ns = q.native.get(u); const span = ns ? sessionSpan(ns) : null;
    rows.push({ session: u, project: q.index.project.get(u) ?? '', harness: ns?.[0]?.harness ?? '', files: k, first: span?.first ?? '', last: span?.last ?? '', transcript: !!ns });
  }
  rows.sort((a, b) => b.last.localeCompare(a.last) || b.files - a.files || a.session.localeCompare(b.session));
  return { matchedFiles: ids.size, sessions: rows.length, rows: rows.slice(0, n) };
}

export interface RelatedResult { sessions: number; related: Array<{ file: string; sessions: number }> }
export function graphRelated(q: GraphQueryEnv, sub: string, n = 15): RelatedResult {
  const ids = matchFiles(q.index, sub); const c = new Map<number, number>(); let ns = 0;
  for (const es of q.index.edges.values()) {
    if (es.size > MEGA_SESSION_FILES) continue;
    let hit = false; for (const i of es.keys()) if (ids.has(i)) { hit = true; break; }
    if (!hit) continue;
    ns++; for (const i of es.keys()) if (!ids.has(i)) c.set(i, (c.get(i) ?? 0) + 1);
  }
  const related = [...c].sort((a, b) => b[1] - a[1] || q.index.files[a[0]]!.localeCompare(q.index.files[b[0]]!)).slice(0, n).map(([i, k]) => ({ file: q.index.files[i]!, sessions: k }));
  return { sessions: ns, related };
}

export interface TimelineResult { sessions: number; first: string; last: string; months: Record<string, number>; undated: number }
export function graphTimeline(q: GraphQueryEnv, sub: string): TimelineResult {
  const ids = matchFiles(q.index, sub); const months: Record<string, Set<string>> = {}; let first = ''; let last = ''; let n = 0; let undated = 0;
  for (const [u, es] of q.index.edges) {
    let hit = false; for (const i of es.keys()) if (ids.has(i)) { hit = true; break; }
    if (!hit) continue;
    n++;
    const ns = q.native.get(u); const span = ns ? sessionSpan(ns) : null;
    if (!span) { undated++; continue; }
    if (!first || span.first < first) first = span.first; if (span.last > last) last = span.last;
    for (const d of new Set([span.first, span.last])) (months[d.slice(0, 7)] ??= new Set()).add(u);
  }
  return { sessions: n, first, last, months: Object.fromEntries(Object.entries(months).sort().map(([m, s]) => [m, s.size])), undated };
}
