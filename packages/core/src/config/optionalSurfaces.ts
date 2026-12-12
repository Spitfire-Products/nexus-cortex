/**
 * The MCP server names of the optional library/data surfaces that are ACTIVE right now (NEXUS_LIBRARIAN / NEXUS_ONTOLOGY on + their package
 * installed [+ the ontology config]). Empty when both are off — and then nothing is read from disk: the off path is two string compares.
 * The orchestrator treats these exactly like `nexus-desktop` (connected at boot, pinned by name).
 */
import { resolveLibrarian } from './localLibrarian.js';
import { resolveOntology } from './localOntology.js';

export function activeOptionalSurfaceServers(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  if (resolveLibrarian(env).using) out.push('nexus-librarian');
  if (resolveOntology(env).using) out.push('nexus-ontology');
  return out;
}

/**
 * Is this model-facing tool name (`<server>__<tool>`, mcp/mcpToolNamespacing.ts) a tool of one of the ACTIVE optional-surface servers?
 * Those tools are the ones the user switched on by name (NEXUS_LIBRARIAN / NEXUS_ONTOLOGY): the user asks for them in plain words ("call the
 * nexus-librarian corpus_add tool …"), so they must be in the request from the first call — they survive the first-turn anchor
 * (CortexOrchestrator.applyAnchorIfArmed) exactly like the tools the anchor profile itself names. The whole server is direct, setup tools included:
 * the setup tools are ~2.2 KB (librarian) of a ~68 KB request, and the SearchTools discovery they would otherwise need is not offered on the
 * anchored first request. `active` defaults to the live switches; pass it once per request (it reads nothing when both surfaces are off).
 */
export function isOptionalSurfaceToolName(name: string, active: readonly string[] = activeOptionalSurfaceServers()): boolean {
  for (const server of active) if (name.startsWith(`${server}__`)) return true;
  return false;
}
