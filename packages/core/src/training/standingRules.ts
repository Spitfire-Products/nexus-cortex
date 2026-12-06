/**
 * Standing rules — the tool-time memory prior (2026-12-05; spec docs/RECALL_STANDING_RULES_SPEC.md).
 *
 * A rules file (`regex<TAB>id<TAB>rule[<TAB>tools]`) names commands the operator's memory says never to run a certain way ("never pipe
 * mail.py read", "df is not the quota", "no git push"). When a tool call matches, ONE short attributed reminder is PREPENDED to that call's
 * result — the same tail-only, cache-safe channel as the decision-prior lenses (DecisionPriorInjector). Advisory only: a post-call reminder
 * arrives after the call ran, so destructive-action prevention stays in PermissionsMiddleware / PreToolUse hooks.
 *
 * Dark by default (CORTEX_STANDING_RULES === 'true' only; in no profile bundle). With the lever off every function returns the SAME object it
 * was given and nothing is read — bench/headless profiles stay byte-identical. Everything fails open: a bad rules file or regex never throws.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

export interface StandingRule { regex: RegExp; id: string; text: string; tools: Set<string> }

const DEFAULT_TOOLS = ['Bash', 'Shell', 'bash'];
const MAX_MATCH_CHARS = 20_000;     // regexes run on at most this much of a command (pathological input is bounded)
const MAX_RULES_PER_RESULT = 2;
const MAX_REMINDER_CHARS = 600;
const DEFAULT_COOLDOWN = 25;        // tool calls before the same rule may show again in a session

export const standingRulesEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.CORTEX_STANDING_RULES === 'true';

/** Parse the TSV. Comments (#), blanks, lines with < 3 columns and regexes that do not compile are skipped. Never throws. */
export function parseStandingRules(text: string): StandingRule[] {
  const out: StandingRule[] = [];
  if (typeof text !== 'string') return out;
  for (const line of text.split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const p = line.split('\t');
    if (p.length < 3 || !p[0] || !p[1]?.trim() || !p[2]?.trim()) continue;
    try {
      const tools = new Set((p[3]?.trim() ? p[3]!.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_TOOLS));
      out.push({ regex: new RegExp(p[0]), id: p[1].trim(), text: p[2].trim().replace(/\s+/g, ' '), tools });
    } catch { /* bad regex: skip */ }
  }
  return out;
}

const HEREDOC = /<<-?\s*['"]?(\w+)['"]?[^\n]*\n[\s\S]*?\n\s*\1(?=\n|$)/g;
/** Text written INTO a file through a heredoc is not a command — drop it before matching. */
export const stripHeredocs = (cmd: string): string => cmd.replace(HEREDOC, ' ');

export function commandOf(input: unknown): string {
  const i = input as { command?: unknown; cmd?: unknown } | null | undefined;
  const c = i && typeof i === 'object' ? (typeof i.command === 'string' ? i.command : typeof i.cmd === 'string' ? i.cmd : '') : '';
  return c;
}

export function matchStandingRules(rules: StandingRule[], toolName: string, input: unknown): StandingRule[] {
  const cmd = commandOf(input);
  if (!cmd || !rules.length) return [];
  const text = stripHeredocs(cmd.length > MAX_MATCH_CHARS ? cmd.slice(0, MAX_MATCH_CHARS) : cmd);
  return rules.filter((r) => r.tools.has(toolName) && r.regex.test(text));
}

export function formatStandingRuleReminder(rules: StandingRule[]): string | null {
  const use = rules.slice(0, MAX_RULES_PER_RESULT);
  if (!use.length) return null;
  const budget = Math.floor((MAX_REMINDER_CHARS - 60) / use.length);
  const body = use.map((r) => `STANDING RULE (${r.id}): ${r.text.length > budget ? r.text.slice(0, budget - 1) + '…' : r.text}`).join('\n');
  return `<system-reminder>${body}</system-reminder>\n\n`;
}

/** Per-session cooldown: a rule is not repeated within `cooldown` tool calls. */
export class StandingRuleState {
  private n = 0;
  private seen = new Map<string, number>();
  constructor(private cooldown: number = DEFAULT_COOLDOWN) {}
  select(matches: StandingRule[]): StandingRule[] {
    this.n++;
    const out = matches.filter((r) => { const last = this.seen.get(r.id); return last === undefined || this.n - last >= this.cooldown; });
    for (const r of out) this.seen.set(r.id, this.n);
    return out;
  }
}

let cache: { file: string; mtimeMs: number; rules: StandingRule[] } | null = null;
export const _resetStandingRulesCache = (): void => { cache = null; };

export function standingRulesPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.CORTEX_STANDING_RULES_FILE || path.join(env.CORTEX_HOME || os.homedir(), '.cortex', 'standing-rules.tsv');
}

/** Load + cache by mtime. Missing/unreadable file → []. Never throws. */
export function loadStandingRules(env: NodeJS.ProcessEnv = process.env): StandingRule[] {
  const file = standingRulesPath(env);
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return [];
    if (cache && cache.file === file && cache.mtimeMs === st.mtimeMs) return cache.rules;
    const rules = parseStandingRules(fs.readFileSync(file, 'utf8'));
    cache = { file, mtimeMs: st.mtimeMs, rules };
    return rules;
  } catch { return []; }
}

export interface ApplyStandingRulesArgs<R extends { content: string; metadata?: any }> {
  env?: NodeJS.ProcessEnv;
  toolUse: { name: string; input: unknown };
  result: R;
  state: StandingRuleState;
  /** engagement evidence hook (the orchestrator banks a steering_injected event) */
  onFire?: (rule: StandingRule) => void;
}

/** The lens: returns `result` itself unless the lever is on AND a rule matched AND the cooldown allows it. */
export function applyStandingRules<R extends { content: string; metadata?: any }>(a: ApplyStandingRulesArgs<R>): R {
  const env = a.env ?? process.env;
  if (!standingRulesEnabled(env)) return a.result;
  try {
    if (a.result.metadata?.loopToolBlock || typeof a.result.content !== 'string') return a.result; // a block/redirect already steers this call
    const rules = loadStandingRules(env);
    if (!rules.length) return a.result;
    const matches = matchStandingRules(rules, a.toolUse.name, a.toolUse.input);
    if (!matches.length) { a.state.select([]); return a.result; }
    const show = a.state.select(matches).slice(0, MAX_RULES_PER_RESULT);
    const reminder = formatStandingRuleReminder(show);
    if (!reminder) return a.result;
    for (const r of show) { try { a.onFire?.(r); } catch { /* observability only */ } }
    return { ...a.result, content: reminder + a.result.content };
  } catch { return a.result; }
}

export const standingRulesCooldown = (env: NodeJS.ProcessEnv = process.env): number => {
  const n = Number(env.CORTEX_STANDING_RULES_COOLDOWN); return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_COOLDOWN;
};
