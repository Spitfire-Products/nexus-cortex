/**
 * qwen35 - raw-prompt rendering and emission parsing for the Qwen3.5 family.
 *
 * ChatML frame, with two family differences that are load-bearing:
 *   - NO literal start token: the tokenizer adds nothing at raw-completion time, so a "<s>" must
 *     never be written here.
 *   - The tool dialect is the Qwen3.5 XML family, NOT the Qwen3 JSON-in-tags form. `render` emits the
 *     EXACT call-format block the model was TRAINED on (verbatim from its chat template): the nested
 *     `<tool_call><function=NAME><parameter=k> value </parameter></function></tool_call>` form plus the
 *     <IMPORTANT> reminder, and the system content is appended AFTER the tool block. Serving in the
 *     trained dialect is what makes a small, quantised model emit clean calls; a differently worded
 *     call guideline is a never-trained dialect and produces sloppy output. Do not reorder or reword.
 *     Parsing stays deliberately lenient: `<function name="x">`, `<function=x>` and a bare
 *     `<function x>` are all accepted, as are `<param(eter) name="k">v` and a JSON object as the body,
 *     plus a JSON `<tool_call>{json}</tool_call>` fallback, so an emission that drifts from the format
 *     still degrades to a parsed call.
 *
 * Think control: think-on lets the model open its reasoning span; no-think prefixes the empty think
 * block (the smallest model is served no-think: with think on it overthinks).
 *
 * NOTE on special strings: message content is written into the prompt UNESCAPED, exactly as the
 * trained template does. A message that itself contains `<|im_end|>`, `<|im_start|>`, `</tool_call>`
 * or `</tool_response>` is therefore indistinguishable, in the text, from the format's own markers;
 * a runtime that parses special tokens inside raw text will read them as real markers (a tool result
 * could close a turn early in the model's eyes). This module does not change that: the format is
 * trained byte for byte.
 */
import type { FamilyFormat, ParsedEmission, RawMsg, RenderOpts, RenderParts, ToolDecl } from './types.js';

// The EXACT tool-call instruction block the model was trained on (verbatim from its chat template).
const TOOL_CALL_FORMAT =
  '\n\nIf you choose to call a function ONLY reply in the following format with NO suffix:\n\n' +
  '<tool_call>\n<function=example_function_name>\n' +
  '<parameter=example_parameter_1>\nvalue_1\n</parameter>\n' +
  '<parameter=example_parameter_2>\nThis is the value for the second parameter\n' +
  'that can span\nmultiple lines\n</parameter>\n' +
  '</function>\n</tool_call>\n\n' +
  '<IMPORTANT>\nReminder:\n' +
  '- Function calls MUST follow the specified format: an inner <function=...></function> block must be nested within <tool_call></tool_call> XML tags\n' +
  '- Required parameters MUST be specified\n' +
  '- You may provide optional reasoning for your function call in natural language BEFORE the function call, but NOT after\n' +
  '- If there is no function call available, answer the question like normal with your current knowledge and do not tell the user about function calls\n' +
  '</IMPORTANT>';

/** Header + <tools> framing verbatim from the training template; one tool JSON per line inside
 *  <tools></tools>, then the trained call-format block. Empty when there are no tools. */
export function toolBlock(tools: ToolDecl[] | null): string {
  return tools?.length
    ? '# Tools\n\nYou have access to the following functions:\n\n<tools>\n'
      + tools.map((t) => JSON.stringify(t)).join('\n') + '\n</tools>' + TOOL_CALL_FORMAT
    : '';
}

/** One tool call in the trained nested call form (argument values are already strings). */
export function formatToolCall(name: string, args: Array<[string, string]>): string {
  const params = args.map(([k, v]) => `<parameter=${k}>\n${v}\n</parameter>`).join('\n');
  return `<tool_call>\n<function=${name}>\n${params}${params ? '\n' : ''}</function>\n</tool_call>`;
}

/** Render a prompt in parts: `head + segments.join('') + suffix` is the whole prompt. */
export function renderParts(messages: RawMsg[], tools: ToolDecl[] | null, opts: RenderOpts): RenderParts {
  const tb = toolBlock(tools);
  let sysDone = false;
  const segments: string[] = [];
  for (const m of messages) {
    if (m.role === 'system') {
      // Training order: tool block FIRST, then the system content appended after.
      const sys = [tb, m.content].filter(Boolean).join('\n\n');
      segments.push(`<|im_start|>system\n${sys}<|im_end|>\n`);
      sysDone = true;
    } else if (m.role === 'tool') {
      // The template folds a tool result into a user-role <tool_response> block.
      segments.push(`<|im_start|>user\n<tool_response>\n${m.content}\n</tool_response><|im_end|>\n`);
    } else {
      segments.push(`<|im_start|>${m.role}\n${m.content}<|im_end|>\n`);
    }
  }
  // No start token. With tools but no system message, the tools-only system message goes first.
  const head = !sysDone && tb ? `<|im_start|>system\n${tb}<|im_end|>\n` : '';
  const suffix = '<|im_start|>assistant\n' + (opts.think ? '<think>\n' : '<think>\n\n</think>\n\n');
  return { head, segments, suffix, toolBlock: tb };
}

/** Render a full prompt, ending at the assistant generation position for the requested mode. */
export function render(messages: RawMsg[], tools: ToolDecl[] | null, opts: RenderOpts): string {
  const p = renderParts(messages, tools, opts);
  return p.head + p.segments.join('') + p.suffix;
}

/** Parse an emission: optional think span, tool calls (several styles), the remainder. */
export function parseEmission(text: string): ParsedEmission {
  let think = '';
  let rest = text;
  const closeIdx = text.indexOf('</think>');
  if (closeIdx >= 0) {
    think = text.slice(0, closeIdx).replace('<think>', '').trim();
    rest = text.slice(closeIdx + '</think>'.length);
  }
  const calls: ParsedEmission['calls'] = [];
  // Primary: <function name="x"> or <function=x>, params as <param name="k">v</param> or
  // <parameter=k>v</parameter>. The third alternative (<function NAME>, a bare space-separated name)
  // tolerates the sloppy syntax a small quantised model emits: it turns a near miss into a real call.
  const fnRe = /<function(?:\s+name="([^"]+)"|=([^\s>]+)|\s+([a-zA-Z_][\w.-]*))\s*>([\s\S]*?)<\/function>/g;
  let m: RegExpExecArray | null;
  while ((m = fnRe.exec(rest)) !== null) {
    const name = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    const body = m[4] ?? '';
    const args: Record<string, string> = {};
    const paramRe = /<param(?:eter)?(?:\s+name="([^"]+)"|=([^\s>]+))\s*>([\s\S]*?)<\/param(?:eter)?>/g;
    let pm: RegExpExecArray | null;
    while ((pm = paramRe.exec(body)) !== null) {
      args[(pm[1] ?? pm[2] ?? '').trim()] = (pm[3] ?? '').trim();
    }
    // The model often puts the arguments as a JSON object in the body instead of <param> tags:
    // <function=windowAction>{"action":"tile"}</function>. If no <param> tag matched and the body
    // holds a JSON object, parse it as the arguments.
    if (Object.keys(args).length === 0) {
      const bt = body.trim();
      const jm = bt.startsWith('{') ? bt : (bt.match(/\{[\s\S]*\}/)?.[0] ?? '');
      if (jm) {
        try {
          const obj = JSON.parse(jm) as Record<string, unknown>;
          for (const [k, v] of Object.entries(obj)) args[k] = typeof v === 'string' ? v : JSON.stringify(v);
        } catch { /* not JSON: leave args from <param> (possibly empty) */ }
      }
    }
    if (name) calls.push({ name, args });
  }
  // Fallback: JSON-style <tool_call>{"name":..., "arguments":{...}}</tool_call>
  if (calls.length === 0) {
    const tcRe = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tcRe.exec(rest)) !== null) {
      try {
        const obj = JSON.parse(tm[1] ?? '') as { name?: string; arguments?: Record<string, unknown> };
        if (obj.name) {
          const args: Record<string, string> = {};
          for (const [k, v] of Object.entries(obj.arguments ?? {})) args[k] = typeof v === 'string' ? v : JSON.stringify(v);
          calls.push({ name: obj.name, args });
        }
      } catch { /* non-JSON tool_call body: skip */ }
    }
  }
  const content = rest
    .replace(/<function(?:\s+name="[^"]*"|=[^\s>]+|\s+[a-zA-Z_][\w.-]*)\s*>[\s\S]*?<\/function>/g, '')
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '')
    // Strip orphan function tags the small model degenerates into (repeated </function> closers,
    // or an unclosed <function ...> with no </function>).
    .replace(/<\/?function[^>]*>/g, '')
    .replace(/<\|im_end\|>[\s\S]*$/, '')
    .trim();
  return { think, calls, content };
}

export const qwen35Format: FamilyFormat = {
  family: 'qwen35',
  render,
  renderParts,
  toolBlock,
  formatToolCall,
  parseEmission,
};
