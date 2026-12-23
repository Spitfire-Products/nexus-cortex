/**
 * What `cortex librarian|ontology status` prints — the logic lives here, the CLI command is a thin wrapper (operator 2026-12-10).
 * Reports the resolve result (reason included), whether the package can be resolved FROM CORE (what the in-process MCP surface needs),
 * whether its binary is on PATH (what `/ask`, `/data`, `cortex ask|data` need), and — cheaply, never by importing the package — the corpora
 * count (spawns `nexus-librarian list`) or the ontology config file(s) found. The two paths can disagree (a package linked into a workspace is
 * resolvable but has no PATH bin; an `npm install -g` under another prefix has a PATH bin but is not resolvable from core): the lines say so.
 */
import { findOnPath, runOptionalBinary, type AskRunOptions } from '../commands/runOptionalBinary.js';
import { LIBRARIAN_BIN, LIBRARIAN_NOT_INSTALLED } from '../commands/askLibrary.js';
import { ONTOLOGY_BIN, namedOntologyConfig, ontologyConfigFiles } from '../commands/askData.js';
import fs from 'fs';
import { LIBRARIAN_PACKAGE, resolveLibrarian, localLibrarianPackageDir } from './localLibrarian.js';
import { libraryStateFor, scopedLibraryCorpora, libraryStatePath } from './projectLibrary.js';
import { ONTOLOGY_PACKAGE, resolveOntology, localOntologyPackageDir } from './localOntology.js';
import type { OptionalSurface } from './optionalSurface.js';

export type SurfaceKind = 'librarian' | 'ontology';

export interface SurfaceSpec {
  kind: SurfaceKind;
  /** The env switch (`on`). */
  envKey: 'NEXUS_LIBRARIAN' | 'NEXUS_ONTOLOGY';
  packageName: string;
  bin: string;
  server: 'nexus-librarian' | 'nexus-ontology';
  /** the question tools */
  tools: string[];
  /** the tools that change something (the agent asks you first) */
  setupTools: string[];
  /** one plain sentence: which tool for what (printed by `enable`) */
  use: string;
}

export const SURFACE_SPECS: Record<SurfaceKind, SurfaceSpec> = {
  librarian: { kind: 'librarian', envKey: 'NEXUS_LIBRARIAN', packageName: LIBRARIAN_PACKAGE, bin: LIBRARIAN_BIN, server: 'nexus-librarian', tools: ['corpus_list', 'corpus_search', 'corpus_answer'], setupTools: ['corpus_add', 'corpus_scope', 'corpus_refresh', 'corpus_remove'],
    use: 'corpus_answer for a question about your documents (cited answer), corpus_search to find the passages, corpus_list to see which libraries exist and which are searched from the current directory.' },
  ontology: { kind: 'ontology', envKey: 'NEXUS_ONTOLOGY', packageName: ONTOLOGY_PACKAGE, bin: ONTOLOGY_BIN, server: 'nexus-ontology', tools: ['data_describe', 'data_query', 'data_sql'], setupTools: ['data_detect', 'data_connect', 'data_approve', 'data_remove'],
    use: 'data_query for a figure from your database in plain language, data_describe for what can be asked, data_sql for a structured query when the names are known, data_propose to record a change the definitions need (a person reviews it: cortex ontology review).' },
};

export function resolveSurface(kind: SurfaceKind, env: NodeJS.ProcessEnv = process.env): OptionalSurface {
  return kind === 'librarian' ? resolveLibrarian(env) : resolveOntology(env);
}

export interface SurfaceStatusOptions { env?: NodeJS.ProcessEnv; run?: AskRunOptions; cwd?: string; home?: string }

/** One line of printable text from a value the binary printed (no control characters, bounded). */
const plain = (v: unknown): string => String(v).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);
/** One line per library from the `level` / `levelNote` fields of `doctor --json` (librarian 0.3+: 1 = word matching, plus sgrep; 2 = the neural leg answers too). A library without the field (an older binary) gets no line. */
function librarianLevelLines(corpora: Array<{ id?: unknown; level?: unknown; levelNote?: unknown }>): string[] {
  const lines: string[] = [];
  for (const c of corpora) {
    if (!c || (typeof c.level !== 'number' && typeof c.level !== 'string') || c.level === '') continue;
    const note = typeof c.levelNote === 'string' && c.levelNote.trim() ? ` (${plain(c.levelNote)})` : '';
    lines.push(`    ${plain(c.id)}  level: ${plain(c.level)}${note}`);
  }
  return lines;
}

/** The semantic-search line from `nexus-librarian doctor --json` (is the semantic leg answering?), then one level line per library when the binary reports it, or null: an older binary (unknown verb), no JSON, a timeout — status never fails because doctor did. */
async function librarianSemanticLines(env: NodeJS.ProcessEnv, run?: AskRunOptions): Promise<string[] | null> {
  try {
    const r = await runOptionalBinary({ bin: LIBRARIAN_BIN, args: ['doctor', '--json'], notInstalledText: LIBRARIAN_NOT_INSTALLED }, { timeoutMs: 30_000, env, ...run });
    if (r.timedOut || r.notInstalled) return null;
    const j = JSON.parse(r.stdout) as { corpora?: Array<{ id?: unknown; status?: unknown; degraded?: unknown; level?: unknown; levelNote?: unknown }>; libraries?: Array<{ id?: unknown; checked?: unknown }> };   // exit 1 = degraded: the JSON is still on stdout
    if (!Array.isArray(j.corpora) || !j.corpora.length) return null;
    const bad = j.corpora.filter((c) => c && c.status === 'degraded');
    // 0.1.1 binaries also list EVERY registered library: say how many were checked (doctor only looks at the libraries that cover the current directory unless --all)
    const notChecked = Array.isArray(j.libraries) ? j.libraries.filter((l) => l && l.checked === false).map((l) => String(l.id)) : [];
    const tail = notChecked.length ? `; not checked here: ${notChecked.join(', ')} (out of scope: nexus-librarian doctor --all)` : '';
    const levels = librarianLevelLines(j.corpora);
    if (bad.length) return [`  semantic search: DEGRADED — ${bad.map((c) => `${String(c.id)} (${c.degraded === 'timeout' ? 'not answering in time' : c.degraded === 'absent' ? 'sgrep not installed' : 'sgrep failed'})`).join(', ')}: results use word matching only (details: nexus-librarian doctor)${tail}`, ...levels];
    return [(j.corpora.some((c) => c && c.status === 'ok') ? '  semantic search: ok' : '  semantic search: off (switched off for the libraries checked)') + (notChecked.length ? ` for ${j.corpora.map((c) => String(c.id)).join(', ')}${tail}` : ''), ...levels];
  } catch { return null; }
}

interface LibraryStatusJson { cwd?: string; registered?: number; searchedHere?: number; libraries?: Array<{ id?: string; root?: string; builtin?: boolean; inScope?: boolean; everywhere?: boolean; files?: number | null; lastIndexed?: string | null; otherTypes?: Record<string, number>; extraction?: unknown; level?: unknown }> }
/** Every registered library with its scope, from `nexus-librarian status --json` (0.1.1+); null when the binary is older or says nothing usable (the caller falls back to the plain count). */
async function librarianLibraryLines(env: NodeJS.ProcessEnv, run?: AskRunOptions): Promise<string[] | null> {
  try {
    const r = await runOptionalBinary({ bin: LIBRARIAN_BIN, args: ['status', '--json'], notInstalledText: LIBRARIAN_NOT_INSTALLED }, { timeoutMs: 15_000, env, ...run });
    if (!r.ok || r.timedOut || r.notInstalled) return null;
    const j = JSON.parse(r.stdout) as LibraryStatusJson; if (!Array.isArray(j.libraries)) return null;
    const n = j.libraries.length; const cwd = j.cwd ?? process.cwd();
    const lines = [`  corpora: ${n} registered; a question from ${cwd} searches ${j.searchedHere ?? j.libraries.filter((l) => l.inScope).length} of them`];
    for (const l of j.libraries) lines.push(`    ${String(l.id)}  in scope here: ${l.inScope ? 'yes' : 'NO'}  everywhere: ${l.builtin ? 'no' : l.everywhere ? 'yes' : 'no'}  ${l.files == null ? 'not indexed yet' : `${l.files} files, indexed ${String(l.lastIndexed ?? '?')}`}  (${l.builtin ? 'built-in docs' : l.root ? `root ${l.root}` : 'hand-written entry, no root'})`);
    // `extraction` / `level` only exist in a librarian that reads Word, Excel, PDF and CSV files (0.2+): say that only when the binary shows it; an older one gets no claim about what it reads
    const reads = j.libraries.some((l) => l.extraction !== undefined || l.level !== undefined);
    for (const l of j.libraries) { const ot = Object.entries(l.otherTypes ?? {}).sort((a, b) => b[1] - a[1]); if (ot.length) lines.push(`      ${String(l.id)}: not indexed — unsupported type: ${ot.slice(0, 6).map(([x, n]) => `${n} ${x}`).join(', ')}${ot.length > 6 ? ', …' : ''}${reads ? ' (types this library was not told to read: add them with --ext; Word, Excel, PDF and CSV files are read when their type is listed)' : ''}`); }
    const out = j.libraries.filter((l) => !l.inScope && !l.builtin).map((l) => String(l.id));
    if (out.length) lines.push(`    not searched from here: ${out.join(', ')} — cortex ask --all, cortex ask --corpus <id>, or cortex librarian scope <id> --everywhere`);
    return lines;
  } catch { return null; }
}

interface SourcesJson { configFile?: string | null; demo?: boolean; sources?: Array<{ name?: string; kind?: string; where?: string; reviewed?: boolean | null; default?: boolean; inScope?: boolean; definitionsNote?: string }>; message?: string }
/** Every connected data source with default / reviewed / read-only / in scope, from `nexus-ontology sources --json`; null when the binary is not there or older. The demo is never listed. */
async function ontologySourceLines(env: NodeJS.ProcessEnv, run?: AskRunOptions): Promise<string[] | null> {
  try {
    const r = await runOptionalBinary({ bin: ONTOLOGY_BIN, args: ['sources', '--json'], notInstalledText: '' }, { timeoutMs: 15_000, env: { ...env, ONTOLOGY_NO_DEMO: '1' }, ...run });
    if (!r.ok || r.timedOut || r.notInstalled) return null;
    const j = JSON.parse(r.stdout) as SourcesJson; if (!Array.isArray(j.sources)) return null;
    if (!j.sources.length) return ['  sources: none connected — cortex ontology detect [dir], then cortex ontology connect --sqlite <file> | --stdb <database>'];
    const lines = [`  sources: ${j.sources.length} connected${j.message ? ` — ${j.message}` : ''}`];
    for (const s of j.sources) lines.push(`    ${s.default ? '*' : ' '} ${String(s.name)}  ${String(s.kind)}  ${String(s.where)}  [${[s.default ? 'default' : '', s.reviewed === false ? 'UNREVIEWED draft' : s.reviewed === true ? 'reviewed' : 'hand-written', 'read-only', s.inScope ? 'in scope here' : ''].filter(Boolean).join(' · ')}]`);
    for (const s of j.sources.filter((x) => typeof x.definitionsNote === 'string' && x.definitionsNote)) lines.push(`    note: ${String(s.definitionsNote)}`);   // 0.1.2: a draft written by an older package version (nexus-ontology sources --json)
    for (const s of j.sources.filter((x) => x.reviewed === false)) lines.push(`    next: look at the draft of "${String(s.name)}", then cortex ontology approve ${String(s.name)} (answers say UNREVIEWED until then)`);
    return lines;
  } catch { return null; }
}

/** Lines for `status`. Never throws. */
export async function surfaceStatusLines(kind: SurfaceKind, opts: SurfaceStatusOptions = {}): Promise<string[]> {
  const env = opts.env ?? process.env;
  const spec = SURFACE_SPECS[kind];
  const r = resolveSurface(kind, env);
  const lines = [`${kind}: ${r.using ? `ACTIVE — served in-process as ${spec.server} (tools: ${spec.tools.join(', ')}; setup tools, asked first: ${spec.setupTools.join(', ')}) — a session already running needs a restart to have them` : r.on ? `ON but not active — ${r.reason}` : `off — ${r.reason}`}`];
  if (kind === 'librarian') {
    const mode = (r as { mode?: string }).mode ?? 'off';
    lines.push(`  mode: ${mode}${mode === 'auto' ? ' — on, plus the automatic project library (built in the background for a folder you work in; docs only, nothing written there) and one cited library pointer per prompt while CORTEX_RECALL is on' : mode === 'on' ? ' — the tools only (cortex librarian enable --auto adds the automatic project library)' : ''}`);
    const cwd = opts.cwd ?? process.cwd();
    const rec = libraryStateFor(cwd, env);
    const here = scopedLibraryCorpora(cwd, env);
    lines.push(`  this folder: ${here.length ? `library ${here.map((c) => `"${c.id}"`).join(', ')} covers it` : 'no library of yours covers it'}${rec ? `; automatic mode remembers "${rec.state}"${rec.id ? ` (${rec.id})` : ''}${rec.reason && rec.reason !== rec.state ? `, ${rec.reason}` : ''} since ${rec.at} (${libraryStatePath(env)}; \`cortex librarian forget ${cwd}\` clears it)` : mode === 'auto' ? '; nothing remembered yet' : ''}`);
  }
  const dir = kind === 'librarian' ? localLibrarianPackageDir() : localOntologyPackageDir();
  const bin = findOnPath(spec.bin, env);
  lines.push(`  package ${spec.packageName}: ${dir ? `found (${dir})` : 'not resolvable from here'}`);
  lines.push(`  binary ${spec.bin} on PATH: ${bin ? `yes (${bin})` : 'no'}${spec.kind === 'librarian' ? ' — used by /ask and cortex ask' : ' — used by /data, /ask and cortex data'}`);
  if (!dir && bin) lines.push(`  note: the binary is on PATH but the package is not resolvable from the nexus-cortex install — the agent surface needs it beside nexus-cortex: cortex ${kind} install`);
  if (dir && !bin) lines.push('  note: the package is resolvable (agent surface works) but its binary is not on PATH, so /ask, /data and cortex ask|data cannot reach it');
  if (kind === 'librarian') {
    if (bin) {
      const detailed = await librarianLibraryLines(env, opts.run);
      const run = detailed ? null : await runOptionalBinary({ bin: LIBRARIAN_BIN, args: ['list'], notInstalledText: LIBRARIAN_NOT_INSTALLED }, { timeoutMs: 15_000, env, ...opts.run });
      let n: number | undefined;
      if (detailed) n = Number(/corpora: (\d+)/.exec(detailed[0]!)?.[1] ?? 0); else try { const v = JSON.parse(run!.stdout) as unknown; if (Array.isArray(v)) n = v.length; } catch { /* not JSON */ }
      if (detailed) lines.push(...detailed); else lines.push(n !== undefined ? `  corpora: ${n}` : /No corpora configured|No library is set up/i.test(run!.text) ? '  corpora: 0 — add a folder of documents: cortex librarian add <folder>' : `  corpora: unknown (${run!.text.split('\n')[0] ?? 'no answer'})`);
      if (n !== undefined && n > 0) { const sem = await librarianSemanticLines(env, opts.run); if (sem) lines.push(...sem); }
    } else lines.push('  corpora: unknown (the binary is not on PATH)');
  } else {
    lines.push('  agent setup tools: data_detect (only looks), data_connect / data_approve / data_remove (when the AGENT calls them you are asked first, like a file write; the commands you type yourself — cortex ontology connect … — do not ask: they are you acting; sub-agents get the surface read-only); a new connection is read-only and its drafted definitions are marked unreviewed until approved');
    const srcLines = findOnPath(spec.bin, env) ? await ontologySourceLines(env, opts.run) : null; if (srcLines) lines.push(...srcLines);
    const found = ontologyConfigFiles(env, opts.cwd, opts.home).filter((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } });
    const named = namedOntologyConfig(env, opts.cwd);
    if (named && !named.isFile) lines.push(`  config: ONTOLOGY_CONFIG names ${named.path}, which is not a file that exists — ontology 0.2.1 and later reports this as an error and reads no other config: fix the path, or unset ONTOLOGY_CONFIG`);
    else lines.push(found.length ? `  config: ${found[0]}` : '  config: none — create ~/.cortex/ontology.json, or just connect a database: cortex ontology connect --sqlite <file> | --stdb <database> (or ask the agent); until then the agent has no data source and never answers from the built-in synthetic demo');
  }
  return lines;
}
