/**
 * The MCP tool announcement (R42): a readable summary of the connected MCP servers, prepended to the user message on the FIRST turn of a session so the model understands
 * the landscape beyond the raw tools array. ONE implementation for the streaming and the non-streaming request path (CortexOrchestrator calls it at both).
 *
 * 2026-12-11 (field reports): the announcement is gated on turn 0, and a RESUMED session starts at turnNumber = its user-message count, so a resumed session never got it — and
 * after `cortex librarian enable` + a restart the agents were never told the corpus_* / data_* tools existed. Now: the optional library / data servers' groups (and ONLY
 * those) are also announced on the first request of a process that is not turn 0, once; and their group carries a purpose sentence and when-to-use lines (config/optionalSurfaceGuide.ts).
 * Every other server's group, and the whole announcement when neither optional server is connected, is byte for byte what it was.
 */
import { surfaceGuideLines } from '../config/optionalSurfaceGuide.js';

/** The server an MCP tool belongs to, for the turn-0 announcement: the tool's own field, its metadata, else the `server__tool` prefix. */
export function mcpServerOfTool(t: { name: string; serverName?: string; metadata?: { serverName?: string } }): string {
  return t.serverName || t.metadata?.serverName || (t.name.includes('__') ? t.name.split('__')[0]! : 'unknown');
}

/** The optional-surface servers whose groups are announced even when the session is not at turn 0. */
export const OPTIONAL_ANNOUNCED_SERVERS: ReadonlySet<string> = new Set(['nexus-librarian', 'nexus-ontology']);

type AnnouncedTool = { name: string; serverName?: string; metadata?: { serverName?: string; rawToolName?: string } };

export interface McpAnnouncement { text: string | null; /** the text carries at least one optional-surface group (the caller remembers it was delivered) */ optional: boolean }

export function buildMcpAnnouncement(mcpTools: readonly AnnouncedTool[], o: { firstTurn: boolean; optionalAnnounced: boolean }): McpAnnouncement {
  if (!mcpTools.length) return { text: null, optional: false };
  const groups = new Map<string, AnnouncedTool[]>();
  for (const t of mcpTools) { const s = mcpServerOfTool(t); if (!groups.has(s)) groups.set(s, []); groups.get(s)!.push(t); }
  const shown = [...groups].filter(([server]) => o.firstTurn || (!o.optionalAnnounced && OPTIONAL_ANNOUNCED_SERVERS.has(server)));
  if (!shown.length) return { text: null, optional: false };
  const lines: string[] = ['# MCP Server Instructions\n\nThe following MCP servers are connected and their tools are available:'];
  let optional = false;
  for (const [server, tools] of shown) {
    lines.push(`\n## ${server}\n${tools.length} tools: ${tools.map((t) => t.name).join(', ')}`);
    if (OPTIONAL_ANNOUNCED_SERVERS.has(server)) {
      optional = true;
      const byRaw = new Map(tools.map((t) => [t.metadata?.rawToolName ?? t.name.split('__').slice(1).join('__'), t.name] as const));
      lines.push(...surfaceGuideLines(server, (raw) => byRaw.get(raw)));
    }
  }
  return { text: `<harness-note source="automated-harness" from-user="false">\n${lines.join('\n')}\n</harness-note>`, optional };
}
