/**
 * Shared types for the raw-prompt renderers of the local small models.
 *
 * EXPERIMENTAL: nothing in the harness calls this module yet.
 */

/** Roles the raw renderers understand. `tool` is a tool result (rendered inside a user turn). */
export type RawRole = 'system' | 'user' | 'assistant' | 'tool';

/** One plain message: a role and a string. Both renderers take a list of these. */
export interface RawMsg {
  role: RawRole;
  content: string;
}

/** A tool declaration in the shape the trained templates print (one JSON object per line). */
export interface ToolDecl {
  type: 'function';
  function: { name: string; description?: string; parameters?: unknown };
}

/** What `parseEmission` extracts from the text a model generated. */
export interface ParsedEmission {
  think: string;
  calls: { name: string; args: Record<string, string> }[];
  content: string;
}

/** The two model families with a trained raw dialect. */
export type RawFamily = 'qwen35' | 'minicpm5';

/** Options of `render`. `think` only changes the generation suffix, never the history. */
export interface RenderOpts {
  think: boolean;
}

/**
 * A rendered prompt split into its three parts: `head + segments.join('') + suffix` is the whole prompt.
 * `segments[j]` is the text of `messages[j]`. `head` is whatever precedes the first message (a literal
 * start token, and, only when no system message was given but tools were, the tools-only system message).
 * `suffix` is the assistant opener plus the think / no-think opener: it is appended last.
 */
export interface RenderParts {
  head: string;
  segments: string[];
  suffix: string;
  /** The exact tool block bytes (empty when there are no tools). */
  toolBlock: string;
}

/** Everything the chain and the canonical mapping need to know about one family. */
export interface FamilyFormat {
  readonly family: RawFamily;
  render(messages: RawMsg[], tools: ToolDecl[] | null, opts: RenderOpts): string;
  renderParts(messages: RawMsg[], tools: ToolDecl[] | null, opts: RenderOpts): RenderParts;
  /** The tool block as printed inside the system message ('' when there are no tools). */
  toolBlock(tools: ToolDecl[] | null): string;
  /** One tool call in the family's trained call form; `args` values are already strings. */
  formatToolCall(name: string, args: Array<[string, string]>): string;
  parseEmission(text: string): ParsedEmission;
}
