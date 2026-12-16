/**
 * The cortex home — the ONE place that decides which directory holds the user's `.cortex` (sessions of a folder without a project,
 * decisions' home fallback, personal agents, config, secrets, schedule, hooks, standing rules, MCP tokens, the harness bin dir).
 *
 * `CORTEX_HOME` relocates it (a scratch home for a test, a second account, a sandbox); unset = the person's home directory. Most files
 * already followed it; this module is what the stragglers (the global session store, the state-dir fallback, personal agents, MCP tokens,
 * the permission-profile lookup, the bin dir hint) now share, so one variable moves them all together.
 *
 * Per-PROJECT state (`<project>/.cortex/sessions`, `decisions.jsonl`) lives in the project folder and does not move with CORTEX_HOME:
 * the project is the unit there, not the user.
 *
 * @module utils/cortexHome
 */
import * as os from 'os';
import * as path from 'path';

/** `CORTEX_HOME` when set (non-blank), else the person's home directory ('' when neither exists). Pure given `env`. */
export function cortexHomeDir(env: NodeJS.ProcessEnv = process.env, homedir: () => string = os.homedir): string {
  const h = String(env.CORTEX_HOME ?? '').trim();
  return h || homedir() || '';
}

/** `<cortex home>/.cortex` (cwd when there is no home at all, as the older helpers did). */
export function cortexUserConfigDir(env: NodeJS.ProcessEnv = process.env, homedir: () => string = os.homedir): string {
  return path.join(cortexHomeDir(env, homedir) || process.cwd(), '.cortex');
}
