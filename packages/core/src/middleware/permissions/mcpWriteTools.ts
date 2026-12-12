/**
 * Write-class MCP tools (2026-12-10). MCP tool calls do not go through the general permission check (the orchestrator's MCP branch skips it; only
 * `load_session` has a gate of its own), so a tool that CHANGES something on the user's machine is classified here by (server, raw tool name) and the
 * orchestrator asks the permission system about it under its canonical `<server>__<tool>` name — the same graylist tier `Write` / `Edit` have: the
 * user is asked unless the session auto-approves (auto-approve / YOLO), and a permission profile cannot turn it into a silent allow.
 *
 * Today: the optional librarian's setup tools (`corpus_add`, `corpus_remove`, `corpus_refresh`, `corpus_scope`) and the optional ontology's (`data_connect`, `data_approve`,
 * `data_remove`). They only read documents / connect a database READ-ONLY and write the package's own config, index and draft files, but they change what
 * the agent will later answer from, so the user says yes first. `corpus_list`, `corpus_search`, `corpus_answer`, `data_describe`, `data_query`,
 * `data_sql` and `data_detect` (it only looks) stay read-class (never asked).
 * A server that is not connected never reaches this table, so with NEXUS_LIBRARIAN / NEXUS_ONTOLOGY unset nothing here is ever consulted.
 */
export const MCP_WRITE_TOOLS: Readonly<Record<string, readonly string[]>> = {
  'nexus-librarian': ['corpus_add', 'corpus_remove', 'corpus_refresh', 'corpus_scope'],
  'nexus-ontology': ['data_connect', 'data_approve', 'data_remove'],
};

const CANONICAL = new Set(Object.entries(MCP_WRITE_TOOLS).flatMap(([server, tools]) => tools.map((t) => `${server}__${t}`)));

/** The canonical `<server>__<tool>` name when this MCP tool is write-class, else undefined. `rawToolName` is the name the server itself uses (un-prefixed). */
export function mcpWriteToolName(serverName: string | undefined, rawToolName: string): string | undefined {
  if (!serverName) return undefined;
  return MCP_WRITE_TOOLS[serverName]?.includes(rawToolName) ? `${serverName}__${rawToolName}` : undefined;
}

/** Is this (canonical) tool name one of the write-class MCP tools? */
export function isMcpWriteToolName(toolName: string): boolean { return CANONICAL.has(toolName); }

/** Why the user is asked, in the user's words — per server (the approval prompt shows it). */
export function mcpWriteToolReason(toolName: string): string {
  if (toolName.startsWith('nexus-ontology__')) return `${toolName} changes which databases the agent can read and how it answers from them (it connects read-only and writes only the ontology's own config and draft files, never the database) and requires approval`;
  return `${toolName} changes the library the agent answers from (it reads your documents and writes only the librarian's own config and index) and requires approval`;
}
