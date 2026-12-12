/**
 * The ONTOLOGY surface (2026-12-10): "ask your databases" for the AGENT — plain-language questions over a semantic layer through the optional
 * @nexus-cortex/ontology package (AGPL-3.0-only OR commercial). Same shape as localDesktop.ts: core never imports the package; when NEXUS_ONTOLOGY=on
 * (`cortex ontology enable`) and the package is installed, it registers the "nexus-ontology" MCP server, served IN-PROCESS (createOntologyMCP over
 * InMemoryTransport) with the tools data_describe / data_query / data_sql and the setup tools data_detect / data_connect / data_approve / data_remove.
 * A config file is NOT required (changed 2026-12-10): the server is registered without one so the agent can offer to connect a database on a fresh
 * install. Without a config the package would answer from its built-in SYNTHETIC demo, which must never be offered to an agent as the user's data —
 * so McpServerRegistry always sets ONTOLOGY_NO_DEMO=1 for the in-process server: no config means zero sources and every question answers
 * "no data source yet". (`/ask` routing, askAnything, still requires a config file before it tries the data side.)
 */
import { ontologyConfigured } from '../commands/askData.js';
import { resolvePackageDir, resolvePackageEntry, switchIsOn, type OptionalSurface, type SurfaceResolveOptions } from './optionalSurface.js';

export const ONTOLOGY_PACKAGE = '@nexus-cortex/ontology';
export type OntologySurface = OptionalSurface;

export function localOntologyPackageDir(): string | null { return resolvePackageDir(ONTOLOGY_PACKAGE); }

export interface OntologyResolveOptions extends SurfaceResolveOptions {
  /** Test seam: is there an ontology config file? Only used for the wording of the reason (no config no longer keeps the surface off). Default: the same check `/ask` routing uses (ontologyConfigured). */
  configured?: () => boolean;
}

export function resolveOntology(env: NodeJS.ProcessEnv = process.env, opts: OntologyResolveOptions = {}): OntologySurface {
  if (!switchIsOn(env.NEXUS_ONTOLOGY)) return { on: false, using: false, reason: 'NEXUS_ONTOLOGY is not set to on (off by default) — `cortex ontology enable` turns it on' };
  const p = resolvePackageEntry(ONTOLOGY_PACKAGE, 'cortex ontology install', opts.packageDir ?? localOntologyPackageDir);
  if ('fail' in p) return p.fail;
  if (!(opts.configured ?? (() => ontologyConfigured(env)))()) {
    return { on: true, using: true, reason: 'ontology on — served in-process as nexus-ontology; no data source is connected yet (no ontology config file: the agent will offer to find and connect one, and never answers from the built-in demo)', indexJs: p.indexJs, packageDir: p.dir };
  }
  return { on: true, using: true, reason: 'ontology on — served in-process as nexus-ontology', indexJs: p.indexJs, packageDir: p.dir };
}
