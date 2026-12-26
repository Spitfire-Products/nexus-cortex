/**
 * Embedded use (a library inside another program's worker): two opt-in restrictions, both OFF by default.
 *
 * - CORTEX_RESPONSES_STATELESS / `responsesStateless`: the OpenAI Responses API without stored state (no previous_response_id, store:false,
 *   the full history on every request, reasoning replayed only with its encrypted content).
 * - CORTEX_CLOSED_TOOLS / `closedTools`: the request lists exactly the named tools and every other tool name is refused at execution.
 *
 * The factory config wins over the environment.
 */
import type { CanonicalMessage } from '../adapters/FormatAdapter.interface.js';

export type ResponsesStatelessSetting = 'openai' | 'off';

/** True when OpenAI Responses requests are to be stateless. Unknown values throw: a mistyped privacy setting must not read as "off". */
export function resolveResponsesStateless(option?: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (option ?? env.CORTEX_RESPONSES_STATELESS ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'off') return false;
  if (raw === 'openai') return true;
  throw new Error(`CORTEX_RESPONSES_STATELESS / responsesStateless: unknown value "${raw}" (use "openai" or "off")`);
}

/**
 * The two sentences the library itself may put into a closed conversation (docs/embedded.md quotes both). Everything else in a request is
 * the caller's system text, the caller's messages, the model's own items and what the listed tools returned.
 */
export const closedRefusal = (name: string): string => `${name} is not available in this session`;
export const CLOSING_ANSWER_INSTRUCTION = 'Give your final answer now in plain text. Do not call any tools.';

/** Tools a closed list may not name: they call other models, start sub-agents without the list, name or connect tools that are not listed. */
export const CLOSED_LIST_REJECTS: ReadonlySet<string> = new Set([
  'AskForAdvice', 'Task', 'Browse', 'WebSearch', 'SearchTools', 'InitCortexContext', 'ListAvailableMcpServers', 'SearchMcpServers',
  'GetMcpConfig', 'EnableMcpServer', 'DisableMcpServer', 'ConfigureMcpServer', 'InitMcpConfig', 'ReconnectMcpServer',
]);

/**
 * The one gate of a closed conversation, applied where every model request is built. A content block is sent only when it carries `own`,
 * which is set solely from what was recorded as the caller's text, the model's output, a tool's result, a tool's image or the closing
 * sentence. A block anything else added or appended (a reminder, a note, a nudge, guidance, a summary) has no mark and is dropped, so a
 * new injection site is closed without knowing about it. A call left without a result is answered with the refusal sentence when its name
 * is not listed, else with an empty result.
 */
export function ownContentOnly(messages: CanonicalMessage[], allows: (name: string) => boolean): CanonicalMessage[] {
  const kept: CanonicalMessage[] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    const content = message.content.filter((b: any) => b.own).map(({ own: _own, ...block }: any) => block);
    if (content.length) kept.push({ ...message, content });
  }
  const answered = new Set(kept.flatMap((m) => m.content.map((b: any) => (b.type === 'tool_result' ? b.toolResult.tool_use_id : undefined))));
  return kept.flatMap((message) => {
    if (message.role !== 'assistant') return [message];
    const unrun = message.content.filter((b: any) => b.type === 'tool_use' && !answered.has(b.toolUse.id));
    if (!unrun.length) return [message];
    const results = unrun.map((b: any) => ({
      type: 'tool_result' as const,
      toolResult: {
        tool_use_id: b.toolUse.id,
        content: allows(b.toolUse.name) ? '' : closedRefusal(b.toolUse.name),
        is_error: !allows(b.toolUse.name),   // the Messages API refuses an error result with no text
        metadata: { functionName: b.toolUse.name },
      },
    }));
    return [message, { ...message, uuid: `${message.uuid}-unrun`, role: 'user' as const, content: results }];
  });
}

export interface ClosedTools {
  /** The entries as given. */
  readonly names: readonly string[];
  /** The MCP servers named by the `<server>__<tool>` entries: the only ones that are connected. */
  readonly servers: ReadonlySet<string>;
  allows(name: string): boolean;
}

/**
 * Parse the closed list. An entry is an exact tool name, or `<server>__*` (every tool of one MCP server). Unset (no option, and an env value
 * that is empty or "off") means no restriction; an empty array from the factory config means NO tools.
 */
export function resolveClosedTools(option?: readonly string[], env: NodeJS.ProcessEnv = process.env): ClosedTools | null {
  let names: string[];
  if (option !== undefined) {
    names = option.map((n) => n.trim()).filter(Boolean);
  } else {
    const raw = (env.CORTEX_CLOSED_TOOLS ?? '').trim();
    if (raw === '' || raw.toLowerCase() === 'off') return null;
    names = raw.split(',').map((n) => n.trim()).filter(Boolean);
  }
  const exact = new Set<string>();
  const wildcards: string[] = [];
  const servers = new Set<string>();
  for (const name of names) {
    const split = name.indexOf('__');
    const server = split > 0 ? name.slice(0, split) : '';
    const star = name.indexOf('*');
    if (star !== -1) {
      if (!server || server.includes('*') || name !== `${server}__*`) {
        throw new Error(`CORTEX_CLOSED_TOOLS / closedTools: "${name}" is not allowed (the only wildcard is <server>__*)`);
      }
      wildcards.push(`${server}__`);
    } else {
      exact.add(name);
    }
    if (server) servers.add(server);
  }
  const rejected = names.filter((n) => CLOSED_LIST_REJECTS.has(n));
  if (rejected.length) {
    throw new Error(`CORTEX_CLOSED_TOOLS / closedTools: ${rejected.join(', ')} cannot be listed (it would call another model, start a sub-agent or name tools that are not listed)`);
  }
  return {
    names,
    servers,
    allows: (name: string) => exact.has(name) || wildcards.some((p) => name.length > p.length && name.startsWith(p)),
  };
}
