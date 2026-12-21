/**
 * fromCanonical - a pure, per-record map from canonical messages to the plain `{role, content}`
 * messages the raw renderers take.
 *
 * The rules that make the rendered prompt prefix-stable (each one is tested):
 *   1. The output for record i depends ONLY on record i and the static options. Never on later
 *      records, on earlier ones, on the clock, or on how many records there are.
 *   2. No budget trimming and no clipping happens here. Dropping old history is a separate, explicit
 *      step (`blockView`) that works on whole records.
 *   3. Object keys inside tool arguments and tool results are written in sorted order (canonical
 *      JSON), so a record that was re-serialised by another program (which may reorder keys) renders
 *      to the same bytes.
 *   4. A system-role canonical record is rendered as a user turn. The system message is the static
 *      option `system` and is always first; a second system message in the middle of a prompt would
 *      repeat the tool block and break the trained layout.
 *
 * What is rendered:
 *   - text blocks as they are; several blocks of one record are joined with a newline;
 *   - an image becomes the fixed stub text IMAGE_STUB (these models take text);
 *   - an assistant `tool_use` block becomes the family's trained call form, in block order, joined to
 *     the text with a newline;
 *   - a `tool_result` block becomes a `tool` message (the renderers print it in the trained
 *     `<tool_response>` form inside a user turn); consecutive results of one record are joined with a
 *     newline into one message. An error flag is not rendered: the trained form has no marker for it;
 *   - `thinking` blocks are left out unless `includeThinking` is set (then they are written as
 *     `<think>\n...\n</think>\n\n` before the assistant text); `redacted_thinking`, server-side tool
 *     blocks and other types are always left out.
 *
 * NOTE: text is passed through unescaped (see the note in the family modules): a text that contains
 * the format's own markers is rendered as it is.
 */
import type { CanonicalContentBlock, CanonicalMessage, CanonicalTool } from '../FormatAdapter.interface.js';
import { minicpm5Format } from './minicpm5.js';
import { qwen35Format } from './qwen35.js';
import type { FamilyFormat, RawFamily, RawMsg, ToolDecl } from './types.js';

/** The fixed text that stands in for an image. */
export const IMAGE_STUB = '[image omitted]';

/** Static options of the mapping. */
export interface RawOpts {
  family: RawFamily;
  /** The static system text. A leading system message is written when this is non-empty or `hasTools` is set. */
  system?: string;
  /** Set when tools are given to the renderer, so a leading system message exists to carry the tool block. */
  hasTools?: boolean;
  /** Keep thinking blocks (default false: omitted). */
  includeThinking?: boolean;
}

export function getFamilyFormat(family: RawFamily): FamilyFormat {
  return family === 'qwen35' ? qwen35Format : minicpm5Format;
}

/** JSON with every object's keys in sorted (UTF-16 code unit) order; otherwise as `JSON.stringify`. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map((x) => canonicalJson(x)).join(',') + ']';
  const o = v as Record<string, unknown>;
  const parts: string[] = [];
  for (const k of Object.keys(o).sort()) {
    if (o[k] === undefined || typeof o[k] === 'function') continue;
    parts.push(JSON.stringify(k) + ':' + canonicalJson(o[k]));
  }
  return '{' + parts.join(',') + '}';
}

function valueText(v: unknown): string {
  return typeof v === 'string' ? v : canonicalJson(v);
}

/** The text of a tool result: a string as it is; a list of blocks by its text parts; any other object as canonical JSON. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((x) => {
      if (typeof x === 'string') return x;
      if (x && typeof x === 'object') {
        const t = (x as { type?: unknown; text?: unknown }).type;
        if (t === 'text' && typeof (x as { text?: unknown }).text === 'string') return (x as { text: string }).text;
        if (t === 'image') return IMAGE_STUB;
      }
      return canonicalJson(x);
    }).join('');
  }
  return canonicalJson(content);
}

function callText(fam: FamilyFormat, b: CanonicalContentBlock): string | null {
  const tu = b.toolUse;
  if (!tu) return null;
  const input = (tu.input ?? {}) as Record<string, unknown>;
  const args: Array<[string, string]> = Object.keys(input).sort()
    .filter((k) => input[k] !== undefined)
    .map((k) => [k, valueText(input[k])]);
  return fam.formatToolCall(tu.name, args);
}

/** The per-record map. Pure: the result depends only on `rec` and `opts`. */
export function recordToRaw(rec: CanonicalMessage, opts: RawOpts): RawMsg[] {
  const fam = getFamilyFormat(opts.family);
  const blocks = rec.content ?? [];
  if (rec.role === 'assistant') {
    const parts: string[] = [];
    const think: string[] = [];
    for (const b of blocks) {
      if (b.type === 'text') { if (b.text) parts.push(b.text); }
      else if (b.type === 'tool_use') { const c = callText(fam, b); if (c !== null) parts.push(c); }
      else if (b.type === 'image') parts.push(IMAGE_STUB);
      else if (b.type === 'thinking') { if (opts.includeThinking && b.thinking) think.push(b.thinking); }
    }
    let content = parts.join('\n');
    if (think.length) content = `<think>\n${think.join('\n')}\n</think>\n\n` + content;
    return content === '' ? [] : [{ role: 'assistant', content }];
  }
  // user (and system, rendered as user): runs of text/image become a user message, runs of tool
  // results become a tool message, in block order.
  const out: RawMsg[] = [];
  let kind: 'user' | 'tool' | null = null;
  let run: string[] = [];
  const flush = () => {
    if (kind === 'user') { const c = run.join('\n'); if (c !== '') out.push({ role: 'user', content: c }); }
    else if (kind === 'tool') out.push({ role: 'tool', content: run.join('\n') });
    kind = null; run = [];
  };
  for (const b of blocks) {
    if (b.type === 'text' || b.type === 'image') {
      const t = b.type === 'image' ? IMAGE_STUB : (b.text ?? '');
      if (t === '') continue;
      if (kind !== 'user') flush();
      kind = 'user'; run.push(t);
    } else if (b.type === 'tool_result' && b.toolResult) {
      if (kind !== 'tool') flush();
      kind = 'tool'; run.push(resultText(b.toolResult.content));
    }
  }
  flush();
  return out;
}

/** The leading system message, or none when there is neither system text nor a tool block to carry. */
export function leadingSystem(opts: RawOpts): RawMsg[] {
  return (opts.system && opts.system !== '') || opts.hasTools ? [{ role: 'system', content: opts.system ?? '' }] : [];
}

/** Canonical messages to raw messages: the leading system message (if any) and then each record's messages in order. */
export function toRawMessages(canonical: CanonicalMessage[], opts: RawOpts): RawMsg[] {
  const out: RawMsg[] = leadingSystem(opts);
  for (const r of canonical) out.push(...recordToRaw(r, opts));
  return out;
}

/** True when the record opens a turn: a user-side record that carries text or an image (not only tool results). */
export function recordStartsTurn(rec: CanonicalMessage): boolean {
  if (rec.role === 'assistant') return false;
  return (rec.content ?? []).some((b) => (b.type === 'text' && !!b.text) || b.type === 'image');
}

/** Canonical tools to the declarations the renderers print. Order is kept; with `sortKeys` the schema keys are sorted. */
export function toToolDecls(tools: CanonicalTool[] | null | undefined, opts: { sortKeys?: boolean } = {}): ToolDecl[] | null {
  if (!tools?.length) return null;
  const sortDeep = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortDeep);
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      const r: Record<string, unknown> = {};
      for (const k of Object.keys(o).sort()) r[k] = sortDeep(o[k]);
      return r;
    }
    return v;
  };
  return tools.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description || undefined,
      parameters: opts.sortKeys ? sortDeep(t.schema) : t.schema,
    },
  }));
}
