/**
 * What `cortex librarian|ontology status` prints — the logic lives here, the CLI command is a thin wrapper (operator 2026-12-10).
 * Reports the resolve result (reason included), whether the package can be resolved FROM CORE (what the in-process MCP surface needs),
 * whether its binary is on PATH (what `/ask`, `/data`, `cortex ask|data` need), and — cheaply, never by importing the package — the corpora
 * count (spawns `nexus-librarian list`) or the ontology config file(s) found. The two paths can disagree (a package linked into a workspace is
 * resolvable but has no PATH bin; an `npm install -g` under another prefix has a PATH bin but is not resolvable from core): the lines say so.
 */
import { findOnPath, runOptionalBinary, type AskRunOptions } from '../commands/runOptionalBinary.js';
import { LIBRARIAN_BIN, LIBRARIAN_NOT_INSTALLED } from '../commands/askLibrary.js';
import { ONTOLOGY_BIN, ontologyConfigFiles } from '../commands/askData.js';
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
  tools: string[];
}

export const SURFACE_SPECS: Record<SurfaceKind, SurfaceSpec> = {
  librarian: { kind: 'librarian', envKey: 'NEXUS_LIBRARIAN', packageName: LIBRARIAN_PACKAGE, bin: LIBRARIAN_BIN, server: 'nexus-librarian', tools: ['corpus_list', 'corpus_search', 'corpus_answer'] },
  ontology: { kind: 'ontology', envKey: 'NEXUS_ONTOLOGY', packageName: ONTOLOGY_PACKAGE, bin: ONTOLOGY_BIN, server: 'nexus-ontology', tools: ['data_describe', 'data_query', 'data_sql'] },
};

export function resolveSurface(kind: SurfaceKind, env: NodeJS.ProcessEnv = process.env): OptionalSurface {
  return kind === 'librarian' ? resolveLibrarian(env) : resolveOntology(env);
}

export interface SurfaceStatusOptions { env?: NodeJS.ProcessEnv; run?: AskRunOptions; cwd?: string; home?: string }

/** One line from `nexus-librarian doctor --json` (is the semantic leg answering?), or null: an older binary (unknown verb), no JSON, a timeout — status never fails because doctor did. */
async function librarianSemanticLine(env: NodeJS.ProcessEnv, run?: AskRunOptions): Promise<string | null> {
  try {
    const r = await runOptionalBinary({ bin: LIBRARIAN_BIN, args: ['doctor', '--json'], notInstalledText: LIBRARIAN_NOT_INSTALLED }, { timeoutMs: 30_000, env, ...run });
    if (r.timedOut || r.notInstalled) return null;
    const j = JSON.parse(r.stdout) as { corpora?: Array<{ id?: unknown; status?: unknown; degraded?: unknown }> };   // exit 1 = degraded: the JSON is still on stdout
    if (!Array.isArray(j.corpora) || !j.corpora.length) return null;
    const bad = j.corpora.filter((c) => c && c.status === 'degraded');
    if (bad.length) return `  semantic search: DEGRADED — ${bad.map((c) => `${String(c.id)} (${c.degraded === 'timeout' ? 'not answering in time' : c.degraded === 'absent' ? 'sgrep not installed' : 'sgrep failed'})`).join(', ')}: results use word matching only (details: nexus-librarian doctor)`;
    return j.corpora.some((c) => c && c.status === 'ok') ? '  semantic search: ok' : '  semantic search: off (switched off for the libraries checked)';
  } catch { return null; }
}

/** Lines for `status`. Never throws. */
export async function surfaceStatusLines(kind: SurfaceKind, opts: SurfaceStatusOptions = {}): Promise<string[]> {
  const env = opts.env ?? process.env;
  const spec = SURFACE_SPECS[kind];
  const r = resolveSurface(kind, env);
  const lines = [`${kind}: ${r.using ? `ACTIVE — served in-process as ${spec.server} (tools: ${spec.tools.join(', ')})` : r.on ? `ON but not active — ${r.reason}` : `off — ${r.reason}`}`];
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
      const run = await runOptionalBinary({ bin: LIBRARIAN_BIN, args: ['list'], notInstalledText: LIBRARIAN_NOT_INSTALLED }, { timeoutMs: 15_000, env, ...opts.run });
      let n: number | undefined;
      try { const v = JSON.parse(run.stdout) as unknown; if (Array.isArray(v)) n = v.length; } catch { /* not JSON */ }
      lines.push(n !== undefined ? `  corpora: ${n}` : /No corpora configured/i.test(run.text) ? '  corpora: 0 — add a folder of documents: cortex librarian add <folder>' : `  corpora: unknown (${run.text.split('\n')[0] ?? 'no answer'})`);
      if (n !== undefined && n > 0) { const sem = await librarianSemanticLine(env, opts.run); if (sem) lines.push(sem); }
    } else lines.push('  corpora: unknown (the binary is not on PATH)');
  } else {
    lines.push('  agent setup tools: data_detect (only looks), data_connect / data_approve / data_remove (asked like a file write; sub-agents get the surface read-only); a new connection is read-only and its drafted definitions are marked unreviewed until approved');
    const found = ontologyConfigFiles(env, opts.cwd, opts.home).filter((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } });
    lines.push(found.length ? `  config: ${found[0]}` : '  config: none — create ~/.cortex/ontology.json, or just connect a database: cortex ontology connect --sqlite <file> | --stdb <database> (or ask the agent); until then the agent has no data source and never answers from the built-in synthetic demo');
  }
  return lines;
}
