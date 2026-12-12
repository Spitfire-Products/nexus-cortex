/**
 * CORTEX_LIFT_TOOL_SURFACE (DARK) — tell the lift-time steerers what the action model can now CALL.
 *
 * At the first tool_result boundary the tool set lifts: the tools of pinned MCP servers (CORTEX_MCP_AUTOCONNECT, the desktop surface, the
 * optional library / data surfaces) enter the tools array. The lift note named only the DEFERRED tools and the lift planner was given the
 * shell tooling only, so a plan could send the model to hunt for a CLI with Bash while the very tool the user named sat in the array.
 * With the lever on:
 *   Part 1 — the planner prompt gains ONE section listing the DIRECT (essential-tier) tools of the pinned servers (plus one persona clause
 *            that tells it to name a tool the task asks for);
 *   Part 2 — the lift note gains ONE sentence naming the tools that just arrived.
 * Both are built here from the canonical MCP tool list the request path uses (names + descriptions as data, never re-parsed from text).
 * Off / unset: nothing in this file is reached from the request path (the resolver gates every call site).
 */

/** The shape this module reads from a canonical tool (structural — no import of the adapter types). */
export interface SurfaceSourceTool {
  name: string;
  description?: string;
  discoveryTier?: string;
  metadata?: { serverName?: string; rawToolName?: string; mcpTool?: boolean } | Record<string, unknown>;
}

export interface LiftSurfaceTool {
  /** MCP server name. */
  server: string;
  /** The exact callable name (`<server>__<tool>`). */
  name: string;
  /** First sentence of the description, <= SURFACE_DESC_CHARS. */
  description: string;
}

export interface LiftToolSurface {
  /** Direct tools of pinned servers, in the order of the canonical list. */
  tools: LiftSurfaceTool[];
  /** Per server: tools that exist but stay deferred (found through SearchTools). Only servers that have direct tools appear. */
  deferredByServer: Record<string, number>;
}

export const SURFACE_MAX_TOOLS = 24;
export const SURFACE_MAX_CHARS = 1800;
export const SURFACE_DESC_CHARS = 90;
export const NOTE_MAX_NAMES = 12;

/** CORTEX_LIFT_TOOL_SURFACE: dark; `on` (also true / 1) enables both parts. */
export function resolveLiftToolSurface(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.CORTEX_LIFT_TOOL_SURFACE ?? '').trim().toLowerCase();
  return v === 'on' || v === 'true' || v === '1';
}

/** The first sentence of a tool description, whitespace-collapsed, trailing period dropped, <= max chars. */
export function firstSentence(description: string | undefined, max = SURFACE_DESC_CHARS): string {
  const flat = (description ?? '').replace(/\s+/g, ' ').trim();
  const m = flat.match(/^(.+?[.!?])(?:\s|$)/);
  let s = (m ? m[1]! : flat).replace(/[.]+$/, '').trim();
  if (s.length > max) s = s.slice(0, Math.max(0, max - 3)).trimEnd() + '...';
  return s;
}

/**
 * The tools of pinned MCP servers as the post-lift request will carry them. A tool is DIRECT when it is in the essential tier (the
 * request path assigns that tier only to a pinned server's curated set, or to every tool of a pinned server without one), or — with
 * deferred loading off — when its server is pinned. Everything else of a server that has direct tools is counted as deferred.
 */
export function collectLiftToolSurface(
  allTools: ReadonlyArray<SurfaceSourceTool>,
  opts: { pinned: ReadonlySet<string>; deferredLoading: boolean },
): LiftToolSurface {
  const tools: LiftSurfaceTool[] = [];
  const deferredAll: Record<string, number> = {};
  for (const t of allTools) {
    const md = (t.metadata ?? {}) as { serverName?: string; mcpTool?: boolean };
    if (md.mcpTool !== true || !md.serverName) continue;
    const server = md.serverName;
    const direct = t.discoveryTier === 'essential' || (!opts.deferredLoading && opts.pinned.has(server));
    if (direct) tools.push({ server, name: t.name, description: firstSentence(t.description) });
    else deferredAll[server] = (deferredAll[server] ?? 0) + 1;
  }
  const withDirect = new Set(tools.map((x) => x.server));
  const deferredByServer: Record<string, number> = {};
  for (const [s, n] of Object.entries(deferredAll)) if (withDirect.has(s)) deferredByServer[s] = n;
  return { tools, deferredByServer };
}

export interface PlannerToolSection {
  /** The section text appended to the planner user prompt. */
  text: string;
  servers: string[];
  /** Tools listed by name. */
  tools: number;
  /** Listed tool names (exact callable names) — for the engagement check on the returned plan. */
  names: string[];
  chars: number;
}

const SECTION_HEAD = 'TOOLS THE AGENT CAN CALL DIRECTLY (besides the shell; call them by the exact names shown):';

function renderSection(listed: LiftSurfaceTool[], surface: LiftToolSurface): string {
  const order: string[] = [];
  for (const t of listed) if (!order.includes(t.server)) order.push(t.server);
  const direct: Record<string, number> = {};
  for (const t of surface.tools) direct[t.server] = (direct[t.server] ?? 0) + 1;
  const lines = order.map((server) => {
    const mine = listed.filter((t) => t.server === server);
    const items = mine.map((t) => (t.description ? `${t.name} — ${t.description}` : t.name));
    const unlisted = (direct[server] ?? 0) - mine.length;
    const deferred = surface.deferredByServer[server] ?? 0;
    if (deferred > 0) items.push(`+${deferred} more via SearchTools`);
    if (unlisted > 0) items.push(`+${unlisted} more callable directly (not listed)`);
    return `- ${server}: ${items.join('; ')}`;
  });
  return `${SECTION_HEAD}\n${lines.join('\n')}`;
}

/** The planner-prompt section; null when there are no direct tools (then the prompt is exactly today's). Capped at 24 tools / 1,800 chars. */
export function buildPlannerToolSection(surface: LiftToolSurface | undefined): PlannerToolSection | null {
  if (!surface || surface.tools.length === 0) return null;
  let listed = surface.tools.slice(0, SURFACE_MAX_TOOLS);
  let text = renderSection(listed, surface);
  while (text.length > SURFACE_MAX_CHARS && listed.length > 1) {
    listed = listed.slice(0, -1);
    text = renderSection(listed, surface);
  }
  const servers: string[] = [];
  for (const t of listed) if (!servers.includes(t.server)) servers.push(t.server);
  return { text, servers, tools: listed.length, names: listed.map((t) => t.name), chars: text.length };
}

/** The persona clause (one bullet, inserted before the output instruction) — present only when the section is. */
export const LIFT_TOOL_SURFACE_CLAUSE =
  '- If the TASK names one of the TOOLS THE AGENT CAN CALL DIRECTLY, or plainly asks for what one of them does, the plan\'s step for it is to ' +
  'CALL THAT TOOL by its exact name — do not substitute a shell search for it. Setup or less common tools of those servers are found with SearchTools.\n';

export interface LiftToolNote {
  /** The sentence appended to the lift note. */
  text: string;
  servers: string[];
  /** Tools named in the sentence. */
  tools: number;
  /** All direct tools (named or counted). */
  directTotal: number;
}

/** The lift-note sentence; null when no pinned server contributed direct tools (then the note is exactly today's). */
export function buildLiftToolNote(surface: LiftToolSurface | undefined): LiftToolNote | null {
  if (!surface || surface.tools.length === 0) return null;
  const named = surface.tools.slice(0, NOTE_MAX_NAMES);
  const restDirect = surface.tools.length - named.length;
  const servers: string[] = [];
  for (const t of surface.tools) if (!servers.includes(t.server)) servers.push(t.server);
  const deferred = servers.reduce((n, s) => n + (surface.deferredByServer[s] ?? 0), 0);
  let list = named.map((t) => t.name).join(', ');
  if (restDirect > 0) list += `, and ${restDirect} more`;
  const defTail = deferred > 0 ? ` (+${deferred} more from these servers via SearchTools)` : '';
  return {
    text: `Now directly callable: ${list}${defTail}. If the request named one of them, call it now.`,
    servers,
    tools: named.length,
    directTotal: surface.tools.length,
  };
}

/** Does the returned plan text contain any listed exact tool name? (engagement evidence for the lift_plan event) */
export function planNamesAnyTool(plan: string, names: ReadonlyArray<string>): boolean {
  return names.some((n) => n.length > 0 && plan.includes(n));
}
