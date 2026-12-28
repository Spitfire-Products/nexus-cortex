#!/usr/bin/env node

/**
 * cortex — Natural language interface to the Nexus Cortex library
 *
 * Usage:
 *   cortex "Read package.json and tell me the version"
 *   cortex --model deepseek-flash "Explain generics"
 *   cortex --resume abc123 "Continue from where we left off"
 *   cortex --new "Start a fresh conversation"
 *   cortex --json "Give me raw response"
 *   cortex --stats
 *   cortex --sessions
 *
 * Connects to a running Nexus Cortex server (default: 127.0.0.1:4000).
 * If no server is running, prints instructions to start one.
 *
 * Designed for:
 *   - Quick natural language queries from the shell
 *   - Agent-to-agent communication (invoke as a task tool)
 *   - Scripting and pipeline integration (--json mode)
 *   - Multi-turn conversations via session resume
 */

import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join, resolve } from 'path';
import { existsSync, readFileSync, realpathSync, mkdirSync, openSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { createRequire } from 'module';
import { Agent as UndiciAgent } from 'undici';
import { isStaleServer, staleServerPolicy, wrongProject } from './stale-server.js';
import { positionalArgs } from './first-positional.js';
// Node 25's "ExperimentalWarning: localStorage is not available…" (a feature probe, nothing about this program) never lands under a status command.
const __quietWarnings = createRequire(import.meta.url)('./quiet-warnings.cjs');
__quietWarnings();

// 🔴 ENV BOOTSTRAP FIRST (operator directive: seed+load .env "no matter how
// invoked"). This bin historically NEVER ran bootstrapEnv — it read only the raw
// shell env, so .env values (DEFAULT_MODEL_ID, CORTEX_CLIENT_FETCH_TIMEOUT_MS, …)
// never reached the CLI's own pre-send decisions even though the server it spawns
// loaded them. Must run BEFORE any process.env read below. Best-effort.
// The env for a delegated subcommand child (below): WITHOUT the vault keys this bootstrap copied in, so the child's own bootstrap loads
// and tracks them itself (2026-11-16: the child saw them as REAL env, so `secrets exec --only A` passed every key and counted 0 injected).
let __childEnv = () => process.env;
try {
  const { bootstrapEnv, envWithoutVault, installCliSecretReminder } = await import('@nexus-cortex/core');
  if (typeof envWithoutVault === 'function') __childEnv = () => envWithoutVault(process.env);
  const { fileURLToPath: __f } = await import('node:url');
  const { dirname: __d, resolve: __r } = await import('node:path');
  bootstrapEnv(__r(__d(__f(import.meta.url)), '..')); // bin/.. = the cli package root
  // secrets that are about to expire: one line each on stderr when the command ends (a terminal only; core decides)
  if (typeof installCliSecretReminder === 'function') installCliSecretReminder({ argv: process.argv.slice(2) });
} catch { /* core unresolvable or read-only fs — proceed with shell env */ }

// The headless server's credential (CORTEX_SERVER_TOKEN, or the token file the server keeps per port). Added to every request to the server
// below; harmless while the server does not ask for it (CORTEX_SERVER_AUTH=loopback), required once it does (token). A lean module, not the barrel.
let __serverHeaders = (_target, base = {}) => base;
let __serverTokenPath = null;
let __isLoopbackBind = () => true;
try { ({ serverHeaders: __serverHeaders, serverTokenPath: __serverTokenPath, isLoopbackBind: __isLoopbackBind } = await import('@nexus-cortex/core/config/serverToken.js')); } catch { /* an older core: no credential to add */ }
function serverFetch(url, init = {}, tokenTarget = url) {
  return fetch(url, { ...init, headers: __serverHeaders(tokenTarget, init.headers || {}) });
}

// Non-streaming turns send response headers only when the WHOLE turn completes,
// so node fetch's built-in undici defaults (headersTimeout 300s) kill any slow
// local-model turn with a bare "fetch failed" BEFORE our AbortSignal (10 min)
// ever fires. Same defect class as the autoresearch bench dispatcher fix.
const CLIENT_FETCH_TIMEOUT_MS = parseInt(process.env.CORTEX_CLIENT_FETCH_TIMEOUT_MS || '900000', 10);
const LONG_TIMEOUT_DISPATCHER = new UndiciAgent({
  headersTimeout: CLIENT_FETCH_TIMEOUT_MS,
  bodyTimeout: CLIENT_FETCH_TIMEOUT_MS,
});

const __cortex_require = createRequire(import.meta.url);
const __cortex_filename = fileURLToPath(import.meta.url);
const __cortex_dirname = dirname(realpathSync(__cortex_filename));
const MONOREPO_ROOT = resolve(__cortex_dirname, '..', '..', '..');

// Locate the server entry. From a git clone it's the monorepo's built server;
// from an npm install (`@nexus-cortex/cli` alongside `@nexus-cortex/server`) it's
// resolved through node_modules. Falls back to the monorepo path so the
// "not found" guidance in startServer() still fires when neither exists.
function resolveServerEntry() {
  const monorepoServer = join(MONOREPO_ROOT, 'packages', 'server', 'dist', 'index.js');
  if (existsSync(monorepoServer)) return monorepoServer;
  try {
    return __cortex_require.resolve('@nexus-cortex/server');
  } catch {
    return monorepoServer;
  }
}
const SERVER_ENTRY = resolveServerEntry();

// Resolve CORTEX_ROOT (the install root holding the shipped .cortex scaffold —
// builtin agents/skills) when the user hasn't set it. Git clone → the monorepo
// root; npm install → this package's root, where prepack vendored the scaffold.
// Inherited by the spawned server, so AgentStore/SkillTool builtin tiers resolve.
const CLI_PKG_ROOT = resolve(__cortex_dirname, '..');
if (!process.env.CORTEX_ROOT) {
  if (existsSync(join(MONOREPO_ROOT, '.cortex'))) process.env.CORTEX_ROOT = MONOREPO_ROOT;
  else if (existsSync(join(CLI_PKG_ROOT, '.cortex'))) process.env.CORTEX_ROOT = CLI_PKG_ROOT;
}

const BASE_PORT = process.env.PORT || '4000';
// The literal 127.0.0.1, not `localhost`: the server binds 127.0.0.1 (IPv4) by default and `localhost` can resolve to ::1 first (Node 18 has no
// address fallback), which would be refused. A CORTEX_URL the user set is used exactly as given.
const BASE_URL = process.env.CORTEX_URL || `http://127.0.0.1:${BASE_PORT}`;

let serverProcess = null;

// ── Argument parsing ──────────────────────────────────────────────

const args = process.argv.slice(2);

// ── Version ───────────────────────────────────────────────────────
// Standalone — no server needed. Reads this package's own package.json.
if (args.includes('--version') || args.includes('-v')) {
  let version = 'unknown';
  try {
    version = JSON.parse(
      readFileSync(join(__cortex_dirname, '..', 'package.json'), 'utf8'),
    ).version;
  } catch { /* leave 'unknown' */ }
  console.log(`cortex ${version}`);
  process.exit(0);
}

// ── Headless Commander delegation ─────────────────────────────────
// `cortex` is primarily the HTTP chat/PR client; the headless Commander program
// (autoresearch, models, message, mcp, config, …) lives in dist/index.js. If the
// first positional arg is one of those subcommands, hand the whole invocation off
// to it — this is what makes `cortex autoresearch experiment … --json` work on PATH
// (the auto-research container contract).
// Parsed during flag-handling further down, but the delegation below may auto-start
// the server before that runs — declare it here (undefined => server uses its default
// idle behavior) so startServer() can read it without hitting the temporal dead zone.
let idleTimeoutFlag;

const COMMANDER_SUBCOMMANDS = new Set([
  'autoresearch', 'models', 'message', 'mcp', 'config', 'permissions', 'context',
  'tools', 'middleware', 'artifact', 'cache', 'system-messages', 'tmux',
  'update', 'uninstall', 'setup',
  // 2026-11-02: these five were registered in src/index.ts but missing here, so `cortex secrets set X` (etc.) was sent to the
  // MODEL as a chat prompt on an auto-started server. tests/binSubcommands.test.ts now fails when the two lists drift.
  'secrets', 'canon', 'features', 'sessions', 'server', 'browser', 'desktop', 'schedule',
  'skills', 'skill',   // 2026-12-12: read-only list / lookup (was sent to the model as a prompt)
  // vault T3/T4 (2026-11-14): missing here sent `cortex browser-secrets list` to the MODEL as a prompt (found by home's real-bin test).
  'browser-secrets',
  // lifecycle hooks trust (2026-11-17)
  'hooks',
  // ask the library (2026-12-06), ask your data (2026-12-10)
  'ask', 'data',
  // optional library / data surfaces for the agent (2026-12-10)
  'librarian', 'ontology',
  // an optional, separately licensed package, passed through unchanged (2026-12-17)
  'genie',
  // one plain model answer for stdin (2026-12-16)
  'complete',
]);
// Skips the VALUE of the global `--server <url>` option (it used to be taken for the subcommand) — see bin/first-positional.js.
const __positionals = positionalArgs(args);
const __firstPositional = __positionals[0];
// 2026-11-12 sub-agent NESTING GUARD: an agent's tool (Bash …) marks its children with CORTEX_TOOL_PARENT_DEPTH (core toolChildEnv). From
// there, anything that would start ANOTHER agent conversation is refused: a prompt / `agent` / `run` / the TUI, and the agent-launching
// subcommands (autoresearch, message, tmux). Info commands (--version, --help, --sessions, --stats, config, secrets, canon, update …) still
// work. Sub-agents go through the bounded Task tool. CORTEX_ALLOW_NESTED_AGENT=true (real env) is the operator override.
{
  const __parent = process.env.CORTEX_TOOL_PARENT_DEPTH;
  // 2026-12-19: --shutdown joined the list (it stops a server and starts nothing). --list-models / --models left it: the bin has no such flag, so
  // `cortex --models` was sent to the model as a prompt, i.e. it started an agent turn from a nested shell. Each flag here ends in
  // an early return of its own below (help prints and exits; --shutdown, --tmux, --sessions, --stats return before any request is built),
  // so none of them can reach the turn even when a prompt is given beside them.
  const __infoOnly = args.some((a) => ['--help', '-h', '--sessions', '--stats', '--shutdown'].includes(a));
  const __launches = !__infoOnly && (!__firstPositional || !COMMANDER_SUBCOMMANDS.has(__firstPositional) || ['autoresearch', 'message', 'tmux'].includes(__firstPositional));
  if (__parent && __launches && process.env.CORTEX_ALLOW_NESTED_AGENT !== 'true') {
    process.stderr.write(`cortex: refused — this command was started by an agent's tool (agent depth ${__parent}), and it would start another agent. `
      + 'Use the Task tool to delegate to a sub-agent (it is depth-bounded); do not launch cortex from a shell inside an agent. '
      + '(Operator override: CORTEX_ALLOW_NESTED_AGENT=true.)\n');
    process.exit(3);
  }
}
if (__firstPositional && COMMANDER_SUBCOMMANDS.has(__firstPositional)) {
  // A few delegated subcommands talk to the cortex server over HTTP (they connect via
  // CortexClient to localhost:PORT). Auto-start the server first so e.g.
  // `cortex mcp enable <name>` works without a running server instead of failing with a
  // bare "fetch failed". File-only subcommands (mcp init/edit/list/validate) don't need it.
  const __sub = __positionals.find((a) => a !== __firstPositional);
  const __needsServer =
    __firstPositional === 'mcp' && ['enable', 'disable', 'tools', 'status', 'server'].includes(__sub);
  if (__needsServer) {
    await ensureServer();
  }
  const CLI_ENTRY = join(__cortex_dirname, '..', 'dist', 'index.js');
  const res = spawnSync(process.execPath, ['--require', join(__cortex_dirname, 'quiet-warnings-preload.cjs'), CLI_ENTRY, ...args], { stdio: 'inherit', env: __childEnv() });
  process.exit(res.status ?? 0);
}

// `cortex agent "<task>"` (alias: `cortex run`) — an autonomous one-shot agent run.
// Same as the chat one-shot, but bundles the unattended defaults: auto-approve tools
// (YOLO), a fresh session, server self-stop on idle, and an optional --cwd to target a
// directory without `cd`. Defaults are applied after flag parsing (below).
let __agentMode = false;
{
  const i = args.findIndex((a) => !a.startsWith('-'));
  if (i !== -1 && (args[i] === 'agent' || args[i] === 'run')) {
    __agentMode = true;
    args.splice(i, 1); // drop the subcommand word; the rest is flags + the task
  }
}

function hasFlag(name) {
  const idx = args.indexOf(name);
  if (idx !== -1) { args.splice(idx, 1); return true; }
  return false;
}

function getFlagValue(name) {
  const idx = args.indexOf(name);
  if (idx !== -1 && idx + 1 < args.length) {
    const val = args[idx + 1];
    args.splice(idx, 2);
    return val;
  }
  return null;
}

// Extract flags before consuming remaining args as prompt
const showHelp = hasFlag('--help') || hasFlag('-h');
const jsonOutput = hasFlag('--json');
let newSession = hasFlag('--new');
const showStats = hasFlag('--stats');
const showSessions = hasFlag('--sessions');
const doShutdown = hasFlag('--shutdown');
const showTmux = hasFlag('--tmux');
const quiet = hasFlag('--quiet') || hasFlag('-q');
const modelId = getFlagValue('--model') || getFlagValue('-m');
const resumeId = getFlagValue('--resume');
const prMode = getFlagValue('--pr');
const timeoutFlag = getFlagValue('--timeout');
idleTimeoutFlag = getFlagValue('--idle-timeout');
const cwdFlag = getFlagValue('--cwd');     // `cortex agent` target directory
hasFlag('--yolo');                         // accepted but redundant — agent auto-approves by default
// 10 min for a message; 30 min for `cortex agent` — an autonomous browsing task routinely runs past 10 min and the CLI then abandoned
// a turn the server was still working (2026-11-02, operator: raise to 30).
const messageTimeoutMs = timeoutFlag ? parseInt(timeoutFlag, 10) : (__agentMode ? 1800000 : 600000);
let prompt = args.join(' ').trim();

// `cortex init` — generate the project CORTEX.md context file (headless parity with the TUI's
// /init slash command). Expands to a generation request; the model runs the init_cortex_context
// tool, which scans the project and writes .cortex/CORTEX.md (auto-loaded as context thereafter).
if (prompt === 'init') {
  prompt =
    'Generate a CORTEX.md project-context file for this project using the init_cortex_context ' +
    'tool. Scan the project structure, key files, dependencies, and npm scripts, and write ' +
    '`.cortex/CORTEX.md`. It is auto-loaded as project context on future runs. Keep it concise.';
}

// Apply `cortex agent` autonomous defaults. Set BEFORE the server is auto-started so the
// spawned server inherits the cwd (project path) + YOLO env.
if (__agentMode) {
  if (cwdFlag) {
    try {
      process.chdir(resolve(cwdFlag));
    } catch (e) {
      process.stderr.write(`[agent] --cwd: cannot enter ${cwdFlag}: ${e.message}\n`);
      process.exit(1);
    }
  }
  newSession = true;                                    // each task is independent
  if (idleTimeoutFlag === null) idleTimeoutFlag = '60'; // server self-stops; no orphan
  // Headless autonomous runs have NO interactive approver — there is no human in the loop
  // to say yes/no to a tool. So the agent auto-approves all tools (the practical reality of
  // unattended operation). Disclosed up front; scope `cortex agent` to a throwaway / worktree
  // / sandbox directory on a real repo. (A future opt-in "agent-safe" profile would hard-deny
  // destructive ops instead of auto-approving — see research/future_ideas.)
  process.env.YOLO = 'true';
  process.stderr.write(
    '[agent] autonomous: auto-approving all tools (headless has no interactive approver). ' +
    'Point it at a throwaway/worktree/sandbox dir if the files matter.\n',
  );
}

// ── Help ──────────────────────────────────────────────────────────

if (showHelp) {
  // The model a request without --model runs on: the server's default (DEFAULT_MODEL_ID after the env bootstrap above, else the shipped
  // fallback) — read from where it is resolved, never typed into this text.
  let __defaultModel = 'the server default';
  try {
    __defaultModel = process.env.DEFAULT_MODEL_ID || (await import('../dist/themes/colors.js')).SHIPPED_FALLBACK_MODEL;
  } catch { /* an unbuilt tree: the generic wording */ }
  console.log(`
cortex — Natural language interface to the Nexus Cortex library

USAGE:
  cortex "your prompt here"              Send a message (continues current session)
  cortex agent "<task>"                  Autonomous one-shot agent run (see below)
  cortex --new "start fresh"             Start new session, then send message
  cortex --model MODEL_ID "prompt"       Use a specific model
  cortex --resume SESSION_ID "prompt"    Resume a specific session
  cortex --json "prompt"                 Output raw JSON response
  cortex --stats                         Show current session stats
  cortex --sessions                      List all sessions
  cortex --quiet "prompt"                Suppress session info, print only response
  cortex --shutdown                      Stop the running server
  cortex --idle-timeout 300 "prompt"     Auto-shutdown server after 300s idle

TERMINAL UIs:
  fuzzycortex, neoncortex                Interactive chat. Type /help inside fuzzycortex / neoncortex for the slash
                                         commands (/model, /session, /continue, /secrets, /config, /about, /exit ...);
                                         they are typed in the chat, they are not flags of this command.

AGENT (autonomous one-shot):
  cortex agent "<task>"                  Run one autonomous agent task to completion, then exit.
  cortex agent --cwd <dir> "<task>"      Target a directory (no need to cd into it first).
                                         Autonomous & unattended: auto-approves all tools
                                         (headless has no interactive approver), starts a fresh
                                         session, and self-stops the server on idle. On a real
                                         repo, point it at a throwaway/worktree/sandbox dir.
                                         Combine with --json for scripting/agent pipelines.
                                         (alias: cortex run "<task>")

FLAGS:
  --help, -h          Show this help
  --version, -v       Print the cortex version and exit
  --model, -m ID      Model to use (default: ${__defaultModel})
  --new               Start a fresh session before sending
  --resume ID         Resume a specific session by UUID
  --json              Output full JSON response (for scripting/agents)
  --quiet, -q         Response text only, no session info
  --timeout MS        Request timeout in ms (default: 600000 = 10 min; agent: 1800000 = 30 min)
  --idle-timeout SECS Auto-shutdown server after N seconds of inactivity
  --cwd DIR           (agent) Run in DIR — the agent's file tools operate there
  --shutdown          Stop the running server and exit
  --tmux              List active tmux sessions with dashboard URLs
  --stats             Show current session statistics
  --sessions          List all saved sessions
  --pr MODE           PR management (review, list, create)

ENVIRONMENT:
  CORTEX_URL          Server URL (default: http://127.0.0.1:4000)
  PORT                Server port (default: 4000)
  SERVER_IDLE_TIMEOUT Server auto-shutdown after N seconds idle (default: 0 = off)

EXAMPLES:
  cortex "What is this project?"
  cortex --model deepseek-flash "Explain TypeScript generics"
  cortex "Read package.json" && cortex "What was the version?"
  cortex --json "list files" | jq '.toolUses[].name'
  cortex --new "Let's start over"

LIBRARY & DATA (optional packages: cortex librarian install / cortex ontology install, then enable):
  cortex ask "<question>"                Cited answer from your document libraries (--all = every library, --corpus <id> = one)
  cortex data "<question>"               Plain-language question over a connected database (read-only)
  cortex librarian add <folder>          Set up a library on a folder of documents; also: status, list, scope, refresh, remove, documents
  cortex ontology connect --sqlite <f>   Connect a database read-only; also: status, detect, approve <name>, sources, remove
  cortex ontology proposals <source>     Changes the agent or usage proposed; then: review <source> <id> --accept|--reject, certify <source> <kind>.<id>, learn <source>, replay <source> last
  In the terminal UI: /ask and /data. After enable, restart the session so the agent gets the tools.

SOURCE DOCUMENT TO PROCEDURE (optional, separately licensed package; not on the public registry):
  cortex genie <args…>                   Passed to the installed package unchanged (output and exit code too); without it: what it is and how to install it

PR MANAGEMENT:
  cortex --pr review owner/repo 123      Review a PR with parallel agents
  cortex --pr list owner/repo            List open PRs
  cortex --pr create owner/repo --branch feature-x  Create PR from changes

AGENT TEAM USAGE:
  The session ID printed after each response enables multi-turn workflows:

    SESSION=$(cortex --quiet --json "Analyze test gaps" | jq -r '.sessionId')
    cortex --resume $SESSION "Now fix the top priority gap"
    cortex --resume $SESSION "Run the tests to verify"

SERVER:
  Auto-starts a server if none is running. The server persists in the
  background after cortex exits. Use --shutdown to stop it.
  Use --idle-timeout to auto-stop the server after a period of inactivity.
`);
  process.exit(0);
}

// ── HTTP helpers ──────────────────────────────────────────────────

async function isServerUp() {
  try {
    const resp = await serverFetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(2000) });
    return resp.ok;
  } catch { return false; }
}

/** True when the server answered "who are you?" (401) or "not you" (403): the request was refused, nothing was done. */
const refusedByServer = (resp) => resp && (resp.status === 401 || resp.status === 403);

/** One plain sentence for a refused request: what was refused, which token this command looked for, and what to set. */
function tokenRefusalMessage(what, resp) {
  let where = '';
  try {
    const u = new URL(BASE_URL);
    if (__serverTokenPath && __isLoopbackBind(u.hostname)) where = ` and then in the file ${__serverTokenPath(u.port || BASE_PORT)}`;
  } catch { /* a malformed CORTEX_URL: name only the setting */ }
  return `[cortex] The server at ${BASE_URL} refused ${what} (HTTP ${resp.status}) because this command could not find the server's token, or was given a wrong one: `
    + `it looked in CORTEX_SERVER_TOKEN${where}, so set CORTEX_SERVER_TOKEN to the token the server was started with, or run this as the same user on the machine that started it.\n`;
}

async function shutdownServer() {
  if (!(await isServerUp())) {
    process.stderr.write(`[cortex] No server running on ${BASE_URL}\n`);
    process.exit(0);
  }
  let resp;
  try {
    resp = await serverFetch(`${BASE_URL}/shutdown`, { method: 'POST', signal: AbortSignal.timeout(5000) });
  } catch {
    process.stderr.write(`[cortex] Failed to reach server for shutdown\n`);
    process.exit(1);
  }
  // 2026-12-19: this used to print "requested" for ANY answer, so a refused request (wrong or missing token) looked like a success
  if (refusedByServer(resp)) {
    process.stderr.write(tokenRefusalMessage('the shutdown request', resp));
    process.exit(1);
  }
  if (!resp.ok) {
    process.stderr.write(`[cortex] The server at ${BASE_URL} did not accept the shutdown request (HTTP ${resp.status}).\n`);
    process.exit(1);
  }
  process.stderr.write(`[cortex] Server shutdown requested\n`);
}

async function startServer() {
  if (!existsSync(SERVER_ENTRY)) {
    console.error('[cortex] Nexus Cortex server not found.');
    console.error('  npm install:  npm install @nexus-cortex/server');
    console.error('  from source:  npm run build  (from the monorepo root)');
    process.exit(1);
  }
  process.stderr.write(`[cortex] No server on ${BASE_URL} -- starting one...\n`);
  const serverArgs = [SERVER_ENTRY];
  if (idleTimeoutFlag) {
    serverArgs.push('--idle-timeout', idleTimeoutFlag);
  }
  // Send the detached server's stdout+stderr to a LOG FILE, not a pipe.
  //
  // Previously stdio was ['ignore','pipe','pipe']. The client read-ends of those
  // pipes close when this short-lived one-shot client EXITS after its command —
  // so the NEXT command makes the still-running detached server write to a broken
  // pipe (EPIPE), which disrupts it and the client's fetch dies with a bare
  // "fetch failed". `browse` writes the most server output (its sub-agent), so it
  // was the reliable trigger; a quiet command like 2+2 often slipped through,
  // which made the failure look intermittent.
  //
  // A file sink has no reader to disappear, so the server never hits EPIPE — and
  // it gives users/containers a real server log to inspect. Readiness is detected
  // via /health polling below, so we never needed to parse the server's stdout.
  // 'w' truncates per fresh server spawn, bounding growth to one server lifetime.
  const logPath = getServerLogPath();
  let logFd;
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    logFd = openSync(logPath, 'w');
  } catch {
    logFd = 'ignore'; // last resort: never fall back to an undrained pipe
  }
  serverProcess = spawn('node', serverArgs, {
    stdio: ['ignore', logFd, logFd],
    // Run the server in — and treat as project root — the directory cortex was invoked
    // from, so `cd foo && cortex "..."` operates on `foo` (not the home dir or a stale
    // PROJECT_PATH from the global ~/.cortex/.env). An explicitly-exported PROJECT_PATH /
    // PROJECT_ROOT still wins (e.g. the autoresearch container sets one deliberately).
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: BASE_PORT,
      CORTEX_SERVER_STRICT_PORT: '1',   // never hop to another port: this CLI only talks to BASE_PORT (m2 11-14: leaked servers on 4001–4005)
      PROJECT_PATH: process.env.PROJECT_PATH || process.cwd(),
      PROJECT_ROOT: process.env.PROJECT_ROOT || process.cwd(),
    },
    detached: true,
  });
  // the child exiting (e.g. CORTEX_SERVER_STRICT_PORT refusing a busy port) is reported at once, not after the full wait (11-14)
  let exitedCode = null;
  serverProcess.once('exit', (code) => { exitedCode = code ?? -1; });
  serverProcess.unref();

  // Wait for healthy (up to 15s)
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 500));
    if (exitedCode !== null) {
      console.error(`[cortex] the server exited during startup (code ${exitedCode}) — is port ${BASE_PORT} held by another program? See ${logPath}`);
      process.exit(1);
    }
    if (await isServerUp()) {
      process.stderr.write(`[cortex] Server ready on ${BASE_URL}\n`);
      return;
    }
  }
  console.error(`[cortex] Server failed to start within 15s (see ${logPath})`);
  process.exit(1);
}

// Where the auto-started background server logs to. Honors CORTEX_HOME/HOME so
// it lands beside the rest of the global config (~/.cortex/server.log).
function getServerLogPath() {
  // Per port (2026-11-02): a second server on another PORT used to truncate the first one's log ('w' per spawn). 4000 keeps server.log.
  return join(getGlobalCortexDir(), BASE_PORT === '4000' ? 'server.log' : `server-${BASE_PORT}.log`);
}

function getGlobalCortexDir() {
  const base = process.env.CORTEX_HOME || homedir() || process.cwd();
  return join(base, '.cortex');
}

// Is at least one provider API key resolvable — from the environment/secrets store
// OR from a .env file (cwd or global)? A BLANK value in a .env (e.g. `DEEPSEEK_API_KEY=`)
// does NOT count: the loader treats it as falsy and falls through to process.env, which is
// exactly how the secrets-store model works (blank .env + key injected via env). So we only
// count a non-empty, non-commented assignment, or a non-empty process.env var.
function hasAnyApiKey() {
  const isKeyName = (k) => /(_API_KEY|_API_TOKEN|_OAUTH_TOKEN)$/.test(k);
  for (const [k, v] of Object.entries(process.env)) {
    if (isKeyName(k) && String(v || '').trim()) return true;
  }
  for (const p of [join(process.cwd(), '.env'), join(getGlobalCortexDir(), '.env')]) {
    try {
      if (!existsSync(p)) continue;
      for (const line of readFileSync(p, 'utf8').split('\n')) {
        if (/^\s*#/.test(line)) continue;
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(\S.*?)\s*$/);
        if (m && isKeyName(m[1]) && m[2].trim()) return true;
      }
    } catch { /* unreadable .env — ignore */ }
  }
  return false;
}

// A blank-value config template — mirrors the project's own .env: every key declared but
// EMPTY, so the loader falls through to the environment/secrets store. NEVER put a non-empty
// placeholder here — it would override a real secret in process.env.
const BLANK_ENV_TEMPLATE = `# Nexus Cortex — your keys & overrides
# Put a provider API key here (or inject it via your environment / secrets store — a
# value set in the environment wins when the line below is left blank). Harness DEFAULTS
# are NOT in this file: they ship in the package (.env.defaults) and are read live, so
# upgrades bring new defaults with nothing to regenerate. Set a lever here only to
# DIVERGE from the shipped default.

ANTHROPIC_API_KEY=
OPENAI_API_KEY=
GEMINI_API_KEY=
DEEPSEEK_API_KEY=
XAI_API_KEY=
`;

// Preflight for the prompt path: a model run needs a key. If none is resolvable, seed a
// blank ~/.cortex/.env so there's a findable file to edit (it didn't exist before the first
// run), print clear guidance, and EXIT WITHOUT starting a server — so we never leave a
// keyless server running that would force a --shutdown + re-invoke. When a key IS present
// (a filled .env, or secrets in the environment), this is a no-op and the run proceeds —
// one-shot. The container case (secrets in env) hits the no-op path and writes nothing.
async function ensureKeysOrExit() {
  if (hasAnyApiKey()) return;
  // No key resolvable. If a server is already running, it was started with no key and has
  // cached that empty config — so even after you add a key it would keep failing until a
  // restart. Drain it now (graceful) so the NEXT run (with your key) starts a fresh server
  // that picks the key up — no manual --shutdown dance.
  try {
    if (await isServerUp()) {
      let drained = null;
      try { drained = await serverFetch(`${BASE_URL}/shutdown`, { method: 'POST', signal: AbortSignal.timeout(5000) }); } catch { /* best-effort */ }
      if (drained && drained.ok) process.stderr.write('[cortex] Stopped the running server so it will pick up your key on the next run.\n');
      else if (refusedByServer(drained)) process.stderr.write(tokenRefusalMessage('the request to stop it', drained));
    }
  } catch { /* never block on the drain */ }
  const dir = getGlobalCortexDir();
  const envPath = join(dir, '.env');
  let seeded = false;
  if (!existsSync(envPath)) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 }); // owner-only when this call creates it; an existing folder keeps its mode
      // Seed a KEYS-ONLY ~/.cortex/.env (bootstrapEnv normally does this already; this is
      // the fallback for the no-key preflight). Harness defaults are NOT copied here — they
      // ship in .env.defaults and are read live, so the user's file stays sparse and an
      // upgrade propagates new defaults with nothing to regenerate.
      writeFileSync(envPath, BLANK_ENV_TEMPLATE);
      seeded = true;
    } catch { /* read-only home — still print guidance below */ }
  }
  // 2026-10-17: in a terminal, hand the first-time user to the setup wizard instead of a bare message.
  if (process.stdin.isTTY && process.stdout.isTTY) {
    process.stderr.write('\n[cortex] No API key found — starting the first-run setup (providers, keys, model roles, web tools).\n');
    process.stderr.write('[cortex] (Run `cortex setup` any time to change these; `cortex config set KEY value` for one setting.)\n\n');
    const CLI_ENTRY = join(__cortex_dirname, '..', 'dist', 'index.js');
    const res = spawnSync(process.execPath, [CLI_ENTRY, 'setup'], { stdio: 'inherit' });
    if ((res.status ?? 1) === 0) process.stderr.write('\n[cortex] Setup complete — run your command again.\n');
    process.exit(res.status ?? 1);
  }
  process.stderr.write('\n[cortex] No API key found — a model run needs one.\n');
  if (seeded) process.stderr.write(`[cortex] Created ${envPath}\n`);
  process.stderr.write('[cortex] Add a provider key, then run again (or run `cortex setup` in a terminal):\n');
  process.stderr.write(`[cortex]   - edit ${envPath}  (e.g. DEEPSEEK_API_KEY=sk-...)\n`);
  process.stderr.write('[cortex]   - or inject it via your environment / secrets store (read from there too)\n');
  process.exit(1);
}

function cliVersion() {
  try { return JSON.parse(readFileSync(join(__cortex_dirname, '..', 'package.json'), 'utf8')).version; } catch { return 'unknown'; }
}

async function ensureServer() {
  if (!(await isServerUp())) {
    await startServer();
    return;
  }
  // 2026-11-14 (m2 battery C5/C7): a server started BEFORE `cortex update` keeps serving the OLD harness — no USER.md slot, no new guards —
  // and nothing said so. Compare versions; by default restart a stale server (CORTEX_STALE_SERVER=warn|fail to change that).
  let sv, sp;
  try { const h = (await (await serverFetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(3000) })).json())?.server; sv = h?.version; sp = h?.projectPath; } catch { /* treat as unknown */ }
  const cv = cliVersion();
  const stale = isStaleServer(sv, cv);
  // a server bound to ANOTHER project would put this turn's memory, files and session there (m2 battery C4) — same policy as a stale one
  const other = !stale && wrongProject(sp, process.env.PROJECT_PATH || process.cwd());
  if (!stale && !other) return;
  const policy = staleServerPolicy(process.env);
  const msg = stale
    ? `[cortex] the server on ${BASE_URL} runs ${sv && sv !== '4.0.0' ? sv : 'an older release'}, this CLI is ${cv}`
    : `[cortex] the server on ${BASE_URL} is bound to ${sp}, but you are in ${process.cwd()}`;
  if (policy === 'warn') { process.stderr.write(`${msg} — continuing on the OLD server (CORTEX_STALE_SERVER=warn)\n`); return; }
  if (policy === 'fail') { process.stderr.write(`${msg} — refusing (CORTEX_STALE_SERVER=fail). Run: cortex --shutdown\n`); process.exit(2); }
  process.stderr.write(`${msg} — restarting it ${stale ? 'so this turn runs the installed version' : 'in this directory'}\n`);
  let restartResp = null;
  try { restartResp = await serverFetch(`${BASE_URL}/shutdown`, { method: 'POST', signal: AbortSignal.timeout(5000) }); } catch { /* it may already be going */ }
  if (refusedByServer(restartResp)) { process.stderr.write(tokenRefusalMessage('the request to restart it', restartResp)); process.exit(2); }
  // wait until the PORT is free, not just until /health stops answering: a server started while the old one still holds the socket hops to
  // port+1 (EADDRINUSE fallback) and this CLI would then talk to nothing (e2e 2026-11-14: new server on 4520, CLI said ready on 4519)
  const { createConnection } = await import('net');
  const portOf = () => Number(new URL(BASE_URL).port || 80);
  // the server binds IPv4 (127.0.0.1 by default); `localhost` can resolve to ::1 first on macOS and report the port free while it is held (m2 11-14)
  const probe = (host) => new Promise((res) => { const c = createConnection({ port: portOf(), host }); c.setTimeout(1000, () => { c.destroy(); res(false); }); c.once('connect', () => { c.destroy(); res(true); }); c.once('error', () => res(false)); });
  const portBusy = async () => (await probe('127.0.0.1')) || (await probe('::1'));
  let free = 0;
  for (let i = 0; i < 80 && free < 3; i++) { free = (await portBusy()) ? 0 : free + 1; await new Promise((r) => setTimeout(r, 250)); }
  if (free < 3) { process.stderr.write(`[cortex] the old server did not release port ${portOf()} — run: cortex --shutdown\n`); process.exit(2); }
  await startServer();
  // verify the server that answers is the one we wanted (version + project)
  try {
    const h = (await (await serverFetch(`${BASE_URL}/health`, { signal: AbortSignal.timeout(3000) })).json())?.server;
    if (isStaleServer(h?.version, cv) || wrongProject(h?.projectPath, process.env.PROJECT_PATH || process.cwd())) {
      process.stderr.write(`[cortex] after the restart ${BASE_URL} still answers as ${h?.version} in ${h?.projectPath} — stop it by hand: cortex --shutdown\n`); process.exit(2);
    }
  } catch { /* startServer already verified it is up */ }
}

async function fetchJSON(path, options = {}, timeoutMs = 30000) {
  try {
    const resp = await serverFetch(`${BASE_URL}${path}`, {
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      dispatcher: LONG_TIMEOUT_DISPATCHER,
      ...options,
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`HTTP ${resp.status}: ${text}`);
    }
    return await resp.json();
  } catch (err) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      console.error(`Request timed out after ${(timeoutMs / 1000).toFixed(0)}s`);
      process.exit(1);
    }
    if (err.cause?.code === 'ECONNREFUSED' || err.message?.includes('ECONNREFUSED')) {
      console.error('[cortex] Lost connection to server at ' + BASE_URL);
      process.exit(1);
    }
    throw err;
  }
}

// ── Commands ──────────────────────────────────────────────────────

/** The sessions kept on disk for this project, read directly (no server). */
async function listSessionsFromFiles() {
  const { resolveContext, JSONLHistoryStore } = await import('@nexus-cortex/core');
  const store = new JSONLHistoryStore({ baseDir: resolveContext({ cwd: process.cwd() }).sessionsDir });
  return await store.listSessions();
}

/** Print the session list (same text for a server answer and for a read of the session files). */
function printSessionList(sessions) {
  if (jsonOutput) {
    console.log(JSON.stringify(sessions, null, 2));
    return;
  }
  if (!Array.isArray(sessions) || sessions.length === 0) {
    console.log('No sessions found.');
    return;
  }
  console.log(`Sessions (${sessions.length}):\n`);
  for (const s of sessions) {
    const modified = s.lastModified || s.metadata?.lastModified;
    const age = modified ? timeSince(new Date(modified)) : '?';
    const msgs = s.messageCount || s.metadata?.messageCount || '?';
    console.log(`  ${s.sessionId.substring(0, 8)}...  ${msgs} msgs  ${age} ago`);
  }
}

async function run() {
  // --shutdown: stop the server and exit
  if (doShutdown) {
    await shutdownServer();
    return;
  }

  // Update check for the direct path (`cortex "<prompt>"`, `cortex agent`). Commander
  // subcommands are delegated earlier and run this same check via the CLI's preAction
  // hook; this covers the non-delegated chat/agent path. Canonical service, best-effort.
  try {
    const { checkForUpdate } = await import('../dist/lifecycle/updateCheck.js');
    await checkForUpdate();
  } catch { /* dist absent in a source checkout, or check failed — never block */ }

  // A prompt/agent run needs a model key. Check BEFORE starting the server so we never
  // leave a keyless server running (which forced the old --shutdown + re-invoke dance).
  // Read-only ops (--stats/--sessions/--tmux/--pr, no prompt) don't need a key and are
  // fine against a keyless server, so only gate the actual prompt path.
  if (prompt) {
    await ensureKeysOrExit();
  }

  // --sessions is a LISTING (2026-12-16, field report: it restarted a stale server and started one when none ran). It never starts or
  // restarts a server: a server that is already up answers as it is (even an older one); otherwise the session files are read directly.
  if (showSessions && !prompt && !showTmux && !showStats) {
    let sessions;
    if (await isServerUp()) {
      const raw = await fetchJSON('/sessions');
      sessions = raw.sessions || raw;
    } else {
      sessions = await listSessionsFromFiles();
    }
    printSessionList(sessions);
    return;
  }

  // --stats is a read too (2026-12-19, field report: from an agent's shell it AUTO-STARTED a server). A server that is up answers; with none
  // running nothing is started: the newest session on disk is named, without live counters.
  if (showStats && !showTmux && !(await isServerUp())) {
    const sessions = await listSessionsFromFiles();
    if (!Array.isArray(sessions) || sessions.length === 0) { console.log('No active session.'); return; }
    if (jsonOutput) { console.log(JSON.stringify({ server: 'not running', session: sessions[0] }, null, 2)); return; }
    const cur = sessions[0];
    console.log(`Session: ${String(cur.sessionId).substring(0, 8)}... (${cur.messageCount || cur.metadata?.messageCount || '?'} messages)`);
    console.log(`(no server is running on ${BASE_URL}, so there are no live counters; this command does not start one)`);
    return;
  }

  await ensureServer();

  // --tmux: list active tmux sessions (served by SandboxViewServer on port+1)
  if (showTmux) {
    try {
      const viewPort = parseInt(BASE_PORT, 10) + 1;
      const viewUrl = `http://127.0.0.1:${viewPort}`;
      const tmuxResp = await serverFetch(`${viewUrl}/api/tmux/sessions`, {
        signal: AbortSignal.timeout(10000),
      }, BASE_URL);
      if (!tmuxResp.ok) throw new Error(`HTTP ${tmuxResp.status}: ${await tmuxResp.text()}`);
      const resp = await tmuxResp.json();
      const sessions = resp.sessions || [];
      if (jsonOutput) {
        console.log(JSON.stringify(resp, null, 2));
        return;
      }
      if (sessions.length === 0) {
        console.log('[OK] No active tmux sessions');
        return;
      }
      const dashboardBase = resp.dashboardUrl || `http://127.0.0.1:${viewPort}/tmux`;
      console.log(`Tmux Sessions (${sessions.length}):\n`);
      for (const s of sessions) {
        const created = s.created ? new Date(s.created).toLocaleString() : '?';
        const lastUsed = s.lastUsed ? new Date(s.lastUsed).toLocaleString() : '?';
        const tag = s.recovered ? '[RECOVERED]' : '[ACTIVE]';
        console.log(`  ${tag} ${s.sessionId}`);
        console.log(`    Directory:  ${s.workingDirectory || '?'}`);
        console.log(`    Created:    ${created}`);
        console.log(`    Last Used:  ${lastUsed}`);
        if (s.recovered && s.recoveredAt) {
          console.log(`    Recovered:  ${new Date(s.recoveredAt).toLocaleString()}`);
        }
        console.log(`    Dashboard:  ${dashboardBase}/${s.sessionId}`);
        console.log('');
      }
    } catch (err) {
      console.error(`[WARN] Failed to list tmux sessions: ${err.message}`);
      process.exit(1);
    }
    return;
  }

  // --sessions: list all sessions (a server that is not up is never started for this: see the listing branch above ensureServer)
  if (showSessions) {
    const raw = await fetchJSON('/sessions');
    printSessionList(raw.sessions || raw); // handle {sessions:[...]} or bare array
    return;
  }

  // --stats: show current session stats
  if (showStats) {
    // Get sessions list to find the current one
    const raw = await fetchJSON('/sessions');
    const sessions = raw.sessions || raw;
    if (!Array.isArray(sessions) || sessions.length === 0) {
      console.log('No active session.');
      return;
    }
    const current = sessions[0]; // most recent
    try {
      const stats = await fetchJSON(`/sessions/${current.sessionId}/stats`);
      if (jsonOutput) {
        console.log(JSON.stringify(stats, null, 2));
      } else {
        console.log(`Session: ${current.sessionId.substring(0, 8)}...`);
        console.log(`Messages: ${stats.messageCount || '?'}`);
        console.log(`Turns: ${stats.turnCount || '?'}`);
        if (stats.tokenUsage) {
          console.log(`Tokens: ${stats.tokenUsage.totalInput || 0} in / ${stats.tokenUsage.totalOutput || 0} out`);
        }
        if (stats.toolUsage) {
          console.log(`Tool calls: ${stats.toolUsage.totalCalls || 0}`);
        }
      }
    } catch (e) {
      console.log(`Session: ${current.sessionId.substring(0, 8)}... (${current.messageCount || '?'} messages)`);
    }
    return;
  }

  // --pr: PR management shorthand
  if (prMode) {
    // Parse: --pr review owner/repo 123, --pr list owner/repo, --pr create owner/repo --branch feature-x
    const mode = prMode; // review, list, create
    const remaining = prompt.split(/\s+/);
    const repo = remaining[0] || '';
    const prNumber = remaining[1] || '';

    if (mode === 'review' && repo && prNumber) {
      prompt = `Use the PRAgent tool in review mode for repo "${repo}" PR #${prNumber}. Extract the diff and metadata, then dispatch parallel audit agents (security, quality, architecture) to review it. Synthesize their findings into a final review.`;
    } else if (mode === 'list' && repo) {
      prompt = `Use the PRAgent tool in list mode for repo "${repo}". Show all open PRs with their number, title, author, and review status.`;
    } else if (mode === 'create' && repo) {
      const branch = getFlagValue('--branch') || 'main';
      prompt = `Use the WorkspaceManager tool to create a worktree for repo "${repo}" on branch "${branch}", then use the PRAgent tool in create mode to set up a PR workflow.`;
    } else {
      console.error('Usage: cortex --pr review owner/repo 123');
      console.error('       cortex --pr list owner/repo');
      console.error('       cortex --pr create owner/repo --branch feature-x');
      process.exit(1);
    }
  }

  // Need a prompt for message commands
  if (!prompt) {
    console.error('Usage: cortex "your prompt here"');
    console.error('       cortex --help for more options');
    process.exit(1);
  }

  // --new: create fresh session first
  if (newSession) {
    // Lifecycle hooks: a scheduled run (`cortex schedule` sets CORTEX_SESSION_SOURCE=schedule) starts its session with SessionStart
    // source=schedule; anything else is `new`. Older servers ignore the body.
    const source = ['schedule', 'update'].includes(process.env.CORTEX_SESSION_SOURCE || '') ? process.env.CORTEX_SESSION_SOURCE : undefined;
    await fetchJSON('/sessions/new', { method: 'POST', ...(source ? { body: JSON.stringify({ source }) } : {}) });
    if (!quiet) {
      process.stderr.write('New session created.\n');
    }
  }

  // --resume: switch to a specific session
  if (resumeId) {
    try {
      const result = await fetchJSON(`/sessions/${resumeId}/load`, { method: 'POST' });
      if (!quiet) {
        process.stderr.write(`Resumed session ${resumeId.substring(0, 8)}... (${result.messageCount} messages)\n`);
      }
    } catch (err) {
      process.stderr.write(`Failed to resume session ${resumeId}: ${err.message}\n`);
      process.exit(1);
    }
  }

  // Build the model ID - only set when user passed -m explicitly. When omitted,
  // leave it out of the payload so the server can pick the session's current model
  // (important on --resume: forcing a local fallback like "grok-4-1-fast-reasoning"
  // would silently override the session's persisted model and break the
  // previous_response_id chain on XAI Responses API sessions).
  const health = await fetchJSON('/health');

  const payload = {
    messages: [{ role: 'user', content: prompt }],
  };
  // The server plans within our timeout (budget visibility, sub-agent limits, forced synthesis) and answers before we give up. Margin =
  // min(5 min, 15%): a sub-agent may run to 30 s before the deadline, and the final synthesis + EndTurn checks then need a few model calls
  // (2026-11-03 cars.com: a 2-min margin left a third delegate running when the client gave up at 30 min). Only with a client timeout.
  if (messageTimeoutMs > 0) payload.turn_deadline_ms = Math.max(60000, messageTimeoutMs - Math.min(300000, Math.floor(messageTimeoutMs * 0.15)));
  if (modelId) {
    payload.model = modelId;
  }

  const data = await fetchJSON('/v1/messages', {
    method: 'POST',
    body: JSON.stringify(payload),
  }, messageTimeoutMs);

  // Lifecycle hooks: a one-shot is a whole session from the hooks' point of view — SessionEnd now (the server keeps the session; a later
  // turn on it fires SessionStart source=resume). No-op without hooks; an older server without the route is ignored.
  // Plain fetch, not fetchJSON: a timeout here must never exit before the answer is printed.
  try {
    await serverFetch(`${BASE_URL}/sessions/current/end`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'oneshot' }),
      signal: AbortSignal.timeout(120000), dispatcher: LONG_TIMEOUT_DISPATCHER });
  } catch { /* best-effort */ }

  // --json: raw output
  if (jsonOutput) {
    // sessionId for agent workflows: the server names it in the response (2026-11-03). Older servers: best-effort lookup of the
    // newest session — never fatal, the finished answer is always printed (a 30 s /sessions timeout used to exit and lose it).
    if (!data.sessionId) {
      try {
        const resp = await serverFetch(`${BASE_URL}/sessions`, { signal: AbortSignal.timeout(30000), dispatcher: LONG_TIMEOUT_DISPATCHER });
        const raw = resp.ok ? await resp.json() : null;
        const sessions = raw ? (raw.sessions || raw) : null;
        if (Array.isArray(sessions) && sessions.length > 0) data.sessionId = sessions[0].sessionId;
      } catch { /* leave sessionId unset */ }
    }
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  // Extract text content
  const text = (data.content || [])
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('\n');

  // Print response
  console.log(text);

  // Print session info to stderr (unless --quiet)
  if (!quiet) {
    const usage = data.usage || {};
    const tools = (data.toolUses || []).length;
    const iterations = data.metadata?.toolCallIterations || 0;
    const parts = [];
    if (usage.inputTokens) parts.push(`${usage.inputTokens} in`);
    if (usage.outputTokens) parts.push(`${usage.outputTokens} out`);
    if (tools > 0) parts.push(`${tools} tool${tools > 1 ? 's' : ''}`);
    if (iterations > 0) parts.push(`${iterations} iteration${iterations > 1 ? 's' : ''}`);
    if (parts.length > 0) {
      process.stderr.write(`\n[${parts.join(' | ')}]\n`);
    }
  }
}

// ── Utilities ─────────────────────────────────────────────────────

function timeSince(date) {
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

// ── Entry point ───────────────────────────────────────────────────

run().catch(err => {
  console.error(err.message || err);
  process.exit(1);
});
