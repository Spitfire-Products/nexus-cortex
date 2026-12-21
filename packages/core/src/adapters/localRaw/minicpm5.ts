/**
 * minicpm5 - raw-prompt rendering and emission parsing for the MiniCPM5 family, in the model's NATIVE
 * dialect.
 *
 * A runtime's generic ChatML template has function calling switched off, so it can never produce the
 * model's <tools>/<function>/<think> dialect: it is rendered by hand here. Two serving modes:
 *   think-on : the assistant opens `<think>\n` and the model reasons first (the agent duty: the
 *              untrained base model's native strength).
 *   no-think : the assistant is PREFILLED with the empty `<think>\n\n</think>\n\n` block (the
 *              turn-prediction duty; matching the serving template's thinking-disabled prefix is
 *              load-bearing).
 *
 * Order is fixed by the training format: a literal `<s>` first, then the system text, THEN the tool
 * block (the opposite of the Qwen3.5 order), and the think prefill last. Do not reorder.
 *
 * NOTE on special strings: message content is written into the prompt UNESCAPED, exactly as the
 * trained template does. A message that itself contains `<|im_end|>`, `<|im_start|>`, `</function>` or
 * `</tool_response>` is indistinguishable, in the text, from the format's own markers; a runtime that
 * parses special tokens inside raw text will read them as real markers (a tool result could close a
 * turn early in the model's eyes). This module does not change that: the format is trained byte for byte.
 */
import type { FamilyFormat, ParsedEmission, RawMsg, RenderOpts, RenderParts, ToolDecl } from './types.js';

const TOOL_GUIDELINES =
  '\n</tools>\n\nTool usage guidelines:\n' +
  '- You may call zero or more functions. If no function calls are needed, just answer normally and do not include any <function ... </function>.\n' +
  '- When calling a function, return an XML object within <function ... </function> using:\n' +
  '<function name="function-name"><param name="param-name">param-value</param></function>';

/** The tool block as printed inside the system message, after the system text. Empty without tools. */
export function toolBlock(tools: ToolDecl[] | null): string {
  return tools?.length
    ? '# Tools\n\nYou are provided with function signatures within <tools></tools> XML tags:\n<tools>\n'
      + tools.map((t) => JSON.stringify(t)).join('\n') + TOOL_GUIDELINES
    : '';
}

/** One tool call in the native call form (argument values are already strings). */
export function formatToolCall(name: string, args: Array<[string, string]>): string {
  return `<function name="${name}">` + args.map(([k, v]) => `<param name="${k}">${v}</param>`).join('') + '</function>';
}

/** Render a prompt in parts: `head + segments.join('') + suffix` is the whole prompt. */
export function renderParts(messages: RawMsg[], tools: ToolDecl[] | null, opts: RenderOpts): RenderParts {
  const tb = toolBlock(tools);
  let sysDone = false;
  const segments: string[] = [];
  for (const m of messages) {
    if (m.role === 'system') {
      const sys = [m.content, tb].filter(Boolean).join('\n\n');
      segments.push(`<|im_start|>system\n${sys}<|im_end|>\n`);
      sysDone = true;
    } else if (m.role === 'tool') {
      // The template folds a tool result into a user-role <tool_response> block.
      segments.push(`<|im_start|>user\n<tool_response>\n${m.content}\n</tool_response><|im_end|>\n`);
    } else {
      segments.push(`<|im_start|>${m.role}\n${m.content}<|im_end|>\n`);
    }
  }
  // The literal start token is REQUIRED: a raw-completion path encodes without special tokens, so the
  // tokenizer's own start-token step never runs, and a missing start token gives degenerate
  // echo / repetition. "<s>" matches as the added token with id 0.
  //
  // QUIRK kept for byte equality: with tools but NO system message, the tools-only system message is
  // written BEFORE the start token. `fromCanonical` and `renderChain` never take that path (they always
  // give a leading system message when there are tools), so the start token stays first there.
  const head = (!sysDone && tb ? `<|im_start|>system\n${tb}<|im_end|>\n` : '') + '<s>';
  const suffix = '<|im_start|>assistant\n' + (opts.think ? '<think>\n' : '<think>\n\n</think>\n\n');
  return { head, segments, suffix, toolBlock: tb };
}

/** Render a full prompt in the model's native dialect, ending at the assistant generation position. */
export function render(messages: RawMsg[], tools: ToolDecl[] | null, opts: RenderOpts): string {
  const p = renderParts(messages, tools, opts);
  return p.head + p.segments.join('') + p.suffix;
}

/** Parse a native emission: optional think span, <function> calls, remainder. */
export function parseEmission(text: string): ParsedEmission {
  let think = '';
  let rest = text;
  const closeIdx = text.indexOf('</think>');
  if (closeIdx >= 0) {
    think = text.slice(0, closeIdx).replace('<think>', '').trim();
    rest = text.slice(closeIdx + '</think>'.length);
  }
  const calls: ParsedEmission['calls'] = [];
  const fnRe = /<function name="([^"]+)">([\s\S]*?)<\/function>/g;
  let m: RegExpExecArray | null;
  while ((m = fnRe.exec(rest))) {
    const args: Record<string, string> = {};
    const paramRe = /<param name="([^"]+)">([\s\S]*?)<\/param>/g;
    let pm: RegExpExecArray | null;
    while ((pm = paramRe.exec(m[2]!))) {
      args[pm[1]!] = pm[2]!.replace(/^\s*<!\[CDATA\[|\]\]>\s*$/g, '').trim();
    }
    calls.push({ name: m[1]!, args });
  }
  const content = rest.replace(fnRe, '').replace(/<\|im_end\|>[\s\S]*$/, '').trim();
  return { think, calls, content };
}

export const minicpm5Format: FamilyFormat = {
  family: 'minicpm5',
  render,
  renderParts,
  toolBlock,
  formatToolCall,
  parseEmission,
};
