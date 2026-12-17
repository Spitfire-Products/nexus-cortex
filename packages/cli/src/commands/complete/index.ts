/**
 * `cortex complete` — one plain answer from the model for the text on stdin: no tools, no session context. For scripts and other programs.
 *
 *   stdin  plain text = the prompt;  with --json-in a JSON object { "system"?: string, "prompt": string }
 *   stdout the answer text and nothing else;  stderr + a non-zero exit on any error
 *   flags  --model/-m <id>   --max-tokens <n>   --timeout <ms>
 *
 * It goes through the harness's own one-shot client in direct mode with `noTools`, and with the quiet settings below so nothing from the user's setup is added to the request:
 * no lifecycle hooks, no tool server of any kind (enableMcp: false: nothing is started, connected or announced on stderr), no recalled memory, no standing rules, no turn-summary call. The system text is one neutral line unless `system` is given.
 * The orchestrator does not read a per-message system text, so the system text replaces the harness's own system prompt through the existing CORTEX_SYSTEM_PROMPT_FILE lever.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { installInternalLogFilter } from '@nexus-cortex/core';
import { OrchestratorClient } from '../../orchestrator/OrchestratorClient.js';
import { resolveSessionModel } from '../../themes/colors.js';

export const COMPLETE_DEFAULT_SYSTEM = 'Answer the request in the user message directly. Reply with the answer only: no preface, no commentary, no tools.';
export const COMPLETE_USAGE = 'usage: cortex complete [--json-in] [--model <id>] [--max-tokens <n>] [--timeout <ms>]   (the prompt on stdin)';

/** What a plain call must not pick up from the user's setup. */
const QUIET_ENV: Record<string, string> = { CORTEX_HOOKS: 'off', MCP_AUTO_INJECT: 'false', CORTEX_RECALL: 'false', CORTEX_STANDING_RULES: 'false', TURN_SUMMARY_PREDICTION: 'false', CORTEX_TASK_INTEGRITY: 'false' };

export interface CompleteOptions { jsonIn?: boolean; model?: string; maxTokens?: string | number; timeout?: string | number }
export interface CompleteDeps {
  readInput?: () => Promise<string>;
  /** The model call: system text, prompt, model, max tokens -> answer text. Default: the harness's one-shot client. */
  complete?: (system: string, prompt: string, model: string, maxTokens?: number) => Promise<string>;
  defaultModel?: () => string;
  out?: (t: string) => void;
  err?: (t: string) => void;
  isTTY?: boolean;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8');
}

/** The text of an orchestrator response (a string, or content blocks). */
export function responseText(res: unknown): string {
  const r = res as { content?: unknown; text?: unknown } | null;
  const c = r?.content ?? r?.text;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter((b: any) => b && (b.type === 'text' || typeof b.text === 'string')).map((b: any) => b.text ?? '').join('');
  return '';
}

async function completeThroughHarness(system: string, prompt: string, model: string, maxTokens?: number): Promise<string> {
  for (const [k, v] of Object.entries(QUIET_ENV)) process.env[k] = v;   // this process makes this one call and exits
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-complete-'));
  const file = path.join(dir, 'system.md');
  fs.writeFileSync(file, system + '\n');
  process.env.CORTEX_SYSTEM_PROMPT_FILE = file; process.env.CORTEX_PROMPT_MASS = 'minimal';   // ONLY this system text: no tool guide, no project files
  const saved = { log: console.log, info: console.info, debug: console.debug };
  // stdout carries the answer only. The harness's own progress lines (console.log / info / debug: "[INIT] ...", model and session notes) are not part of a plain
  // completion: dropped, unless DEBUG=true asks for them (then they go to stderr). Warnings and errors keep going to stderr.
  const debug = process.env.DEBUG === 'true';
  console.log = console.info = console.debug = (...a: unknown[]) => { if (debug) console.error(...a); };
  const restoreFilter = installInternalLogFilter({ isTty: true });   // the artifact registry's first-run line and a failed optional connect are internal detail (DEBUG=true shows them)
  const client = new OrchestratorClient({ mode: 'direct', defaultModelId: model, surface: 'cortexserver', enableMcp: false });   // a plain completion starts, connects and announces NO tool server (desktop, browser, MCP config, librarian, ontology)
  try {
    await client.initialize();
    const res = await client.sendMessage(prompt, { model, noTools: true, ...(maxTokens ? { parameters: { maxTokens } } : {}) });
    return responseText(res);
  } finally {
    await client.disconnect();
    restoreFilter();
    Object.assign(console, saved);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** `cortex complete`: returns the exit code (0 answer written; 1 failure; 2 bad usage). */
export async function runComplete(opts: CompleteOptions = {}, deps: CompleteDeps = {}): Promise<number> {
  const err = deps.err ?? ((t: string) => { process.stderr.write(t); });
  const out = deps.out ?? ((t: string) => { process.stdout.write(t); });
  const num = (v: string | number | undefined, name: string, min: number): number | undefined | Error => {
    if (v === undefined) return undefined; const n = Number(v);
    return Number.isInteger(n) && n >= min ? n : new Error(`${name} must be a whole number of ${min} or more`);
  };
  const maxTokens = num(opts.maxTokens, '--max-tokens', 1); if (maxTokens instanceof Error) { err(`cortex complete: ${maxTokens.message}.\n`); return 2; }
  const timeout = num(opts.timeout, '--timeout', 1); if (timeout instanceof Error) { err(`cortex complete: ${timeout.message}.\n`); return 2; }
  if (deps.readInput === undefined && (deps.isTTY ?? !!process.stdin.isTTY)) { err(`cortex complete: give the prompt on stdin.\n${COMPLETE_USAGE}\n`); return 2; }
  const raw = await (deps.readInput ?? readStdin)();
  let system = COMPLETE_DEFAULT_SYSTEM; let prompt = raw;
  if (opts.jsonIn) {
    let j: { system?: unknown; prompt?: unknown };
    try { j = JSON.parse(raw) as typeof j; } catch { err('cortex complete: --json-in needs a JSON object on stdin.\n'); return 2; }
    if (!j || typeof j !== 'object' || typeof j.prompt !== 'string' || (j.system !== undefined && typeof j.system !== 'string')) { err('cortex complete: the JSON needs "prompt" (a string) and may have "system" (a string).\n'); return 2; }
    prompt = j.prompt; if (typeof j.system === 'string' && j.system.trim()) system = j.system;
  }
  if (!prompt.trim()) { err('cortex complete: the prompt is empty.\n'); return 2; }
  const model = opts.model || (deps.defaultModel ?? (() => resolveSessionModel(null, 'cortexserver')))();
  try {
    const call = (deps.complete ?? completeThroughHarness)(system, prompt, model, maxTokens);
    const text = await (timeout === undefined ? call : Promise.race([call, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`no answer within ${timeout} ms`)), timeout).unref())]));
    if (!text.trim()) { err(`cortex complete: the model (${model}) answered with no text.\n`); return 1; }
    out(text.endsWith('\n') ? text : text + '\n');
    return 0;
  } catch (e) {
    err(`cortex complete: the model call failed (${model}): ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
