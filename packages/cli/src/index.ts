#!/usr/bin/env node
/**
 * Nexus Cortex CLI
 * Main entry point
 */
import * as path from 'node:path';
import * as os from 'node:os';
import { Command, Option } from 'commander';
import { mergeAskOptions } from './commands/ask/register.js';
import { listModels } from './commands/models/list.js';
import { modelInfo } from './commands/models/info.js';
import { modelsSearch } from './commands/models/search.js';
import { modelsCompare } from './commands/models/compare.js';
import { modelsCost } from './commands/models/cost.js';
import { modelsProviders } from './commands/models/providers.js';
import { modelSwitch } from './commands/models/switch.js';
// interactiveChat moved to @nexus-cortex/tui
import { sendSingleMessage } from './commands/chat/single-message.js';
import { serverStart } from './commands/server/start.js';
import { listSessions } from './commands/session/list.js';
import { viewSession } from './commands/session/view.js';
import { exportSession } from './commands/session/export.js';
import { resumeSession } from './commands/session/resume.js';
import { listCheckpoints } from './commands/session/checkpoints.js';
import { sessionStats } from './commands/session/stats.js';
import { sessionsSearch } from './commands/session/search.js';
import { listMcpServers } from './commands/mcp/list.js';
import { mcpStatus } from './commands/mcp/status.js';
import { mcpServer } from './commands/mcp/server.js';
import { mcpTools } from './commands/mcp/tools.js';
import { mcpEnable } from './commands/mcp/enable.js';
import { mcpDisable } from './commands/mcp/disable.js';
import { mcpInit } from './commands/mcp/init.js';
import { mcpValidate } from './commands/mcp/validate.js';
import { mcpEdit } from './commands/mcp/edit.js';
import { permissionsMode } from './commands/permissions/mode.js';
import { permissionsSet } from './commands/permissions/set.js';
import { permissionsAutoApprove } from './commands/permissions/auto-approve.js';
import { permissionsPolicies } from './commands/permissions/policies.js';
import { permissionsTools } from './commands/permissions/tools.js';
import { permissionsGrant } from './commands/permissions/grant.js';
import { permissionsRevoke } from './commands/permissions/revoke.js';
import { configGet } from './commands/config/get.js';
import { featuresShow } from './commands/features/show.js';
import { configSet } from './commands/config/set.js';
import { configCategories } from './commands/config/categories.js';
import { configCategory } from './commands/config/category.js';
import { configReset } from './commands/config/reset.js';
import { configInit } from './commands/config/init.js';
import { updateCli } from './commands/update.js';
import { scheduleCli } from './commands/schedule.js';
import { uninstallCli } from './commands/uninstall.js';
import { checkForUpdate } from './lifecycle/updateCheck.js';
import { ensureTools, installTools, toolsStatus } from './lifecycle/toolsInstall.js';
import { autoResearchEvaluate } from './commands/autoresearch/evaluate.js';
import { autoResearchList } from './commands/autoresearch/list.js';
import { autoResearchBench } from './commands/autoresearch/bench.js';
import { autoResearchExperiment } from './commands/autoresearch/experiment.js';
import { autoResearchFix } from './commands/autoresearch/fix.js';
import { autoResearchJudge } from './commands/autoresearch/judge.js';
import { autoResearchLoop } from './commands/autoresearch/loop.js';
import { autoResearchArms } from './commands/autoresearch/arms.js';
import {
  autoResearchBacklogList,
  autoResearchBacklogShow,
  autoResearchBacklogNext,
  autoResearchBacklogResolve,
  autoResearchBacklogClaim,
  autoResearchBacklogClaimNext,
  autoResearchBacklogRelease,
} from './commands/autoresearch/backlog.js';
import { canonInit } from './commands/canon/init.js';
import { canonArtifactsCmd, canonGraphCmd, canonListCmd, canonPullCmd, canonRechunkCmd, canonSegmentsCmd, canonSyncCmd, canonTranslateCmd, canonWatchCmd } from './commands/canon/pipeline.js';
import { tmuxList } from './commands/tmux/list.js';
import { middlewareList } from './commands/middleware/list.js';
import { middlewareStatus } from './commands/middleware/status.js';
import { middlewareEnable } from './commands/middleware/enable.js';
import { middlewareDisable } from './commands/middleware/disable.js';
import { middlewareConfig } from './commands/middleware/config.js';
import { artifactList } from './commands/artifact/list.js';
import { artifactStop } from './commands/artifact/stop.js';
import { artifactRestart } from './commands/artifact/restart.js';
import { artifactStatus } from './commands/artifact/status.js';
import { sessionCompact } from './commands/session/compact.js';
import { contextStatus } from './commands/context/status.js';
import { contextCompact } from './commands/context/compact.js';
import { contextBoundaries } from './commands/context/boundaries.js';
import { contextStrategy } from './commands/context/strategy.js';
import { contextSavings } from './commands/context/savings.js';
import { toolsList } from './commands/tools/list.js';
import { toolsInfo } from './commands/tools/info.js';
import { cacheMetrics } from './commands/cache/metrics.js';
import { systemMessagesList } from './commands/system-messages/list.js';
import { systemMessagesView } from './commands/system-messages/view.js';
import { systemMessagesReload } from './commands/system-messages/reload.js';
import chalk from 'chalk';

const program = new Command();

program
  .name('cortex')
  .description('Nexus Cortex - Multi-provider LLM CLI')
  .version('4.0.0');

// Global options
program
  .option('--server <url>', 'Server URL', 'http://127.0.0.1:4000')
  .option('--debug', 'Enable debug logging')
  .option('--json', 'Output JSON format')
  .option('--no-color', 'Disable colored output');

// Interactive chat (the `chat` default command) lives in @nexus-cortex/tui now.
// Headless cli: use `message` for one-shot, or the `cortex` HTTP client / `neoncortex` TUI.

// Message command — send a single message and exit
program
  .command('message <prompt>')
  .description('Send a single message and exit')
  .option('-m, --model <id>', 'Model ID to use')
  .option('--system <message>', 'System message')
  .option('--max-tokens <number>', 'Maximum tokens', parseInt)
  .option('--json', 'Output full JSON response')
  .action(async (prompt, options) => {
    const globalOpts = program.opts();
    await sendSingleMessage(prompt, {
      serverUrl: globalOpts.server,
      model: options.model,
      system: options.system,
      maxTokens: options.maxTokens,
      json: options.json || globalOpts.json,
    });
  });

// Models commands
const models = program.command('models').description('Model management');

models
  .command('list')
  .description('List all available models')
  .option('--provider <name>', 'Filter by provider')
  .action(async (options) => {
    const globalOpts = program.opts();
    await listModels({
      serverUrl: globalOpts.server,
      provider: options.provider,
      json: globalOpts.json,
    });
  });

models
  .command('info <id>')
  .description('Show detailed model information')
  .action(async (id) => {
    const globalOpts = program.opts();
    await modelInfo(id, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

models
  .command('search <query>')
  .description('Search models by keyword')
  .option('--provider <name>', 'Filter by provider')
  .action(async (query, options) => {
    const globalOpts = program.opts();
    await modelsSearch(query, {
      serverUrl: globalOpts.server,
      provider: options.provider,
      json: globalOpts.json,
    });
  });

models
  .command('compare <model1> <model2>')
  .description('Compare two models side-by-side')
  .action(async (model1, model2) => {
    const globalOpts = program.opts();
    await modelsCompare(model1, model2, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

models
  .command('cost <id>')
  .description('Show pricing details for a model')
  .action(async (id) => {
    const globalOpts = program.opts();
    await modelsCost(id, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

models
  .command('providers')
  .description('List all providers')
  .action(async () => {
    const globalOpts = program.opts();
    await modelsProviders({
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

models
  .command('switch <session-id> <model-id>')
  .description('Switch model for a session')
  .option('--reason <text>', 'Reason for model switch')
  .action(async (sessionId, modelId, options) => {
    const globalOpts = program.opts();
    await modelSwitch(sessionId, modelId, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
      reason: options.reason,
    });
  });

// Server commands
const server = program.command('server').description('Server management');

server
  .command('status')
  .description('Check server status')
  .action(async () => {
    const globalOpts = program.opts();
    const { CortexClient } = await import('./client/CortexClient.js');
    const client = new CortexClient(globalOpts.server);

    try {
      const health = await client.health();
      console.log(chalk.green('✓ Server is running'));
      console.log(chalk.gray(JSON.stringify(health, null, 2)));
    } catch (error: any) {
      console.error(chalk.red('✗ Server is not responding'));
      console.error(chalk.gray(error.message));
      process.exit(1);
    }
  });

server
  .command('start')
  .description('Start server (if not running)')
  .option('-p, --port <number>', 'Server port', parseInt)
  .option('-d, --detach', 'Run in background')
  .action(async (options) => {
    const globalOpts = program.opts();
    await serverStart({
      serverUrl: globalOpts.server,
      port: options.port,
      detach: options.detach,
    });
  });

// Session commands
const sessions = program.command('sessions').description('Session management');

sessions
  .command('list')
  .description('List all sessions')
  .option('--limit <number>', 'Limit number of sessions', parseInt)
  .action(async (options) => {
    const globalOpts = program.opts();
    await listSessions({
      serverUrl: globalOpts.server,
      json: globalOpts.json,
      limit: options.limit,
    });
  });

sessions
  .command('tui')
  .description('Which version and session is the running fuzzycortex / neoncortex? (read from the state file each TUI writes under the cortex home; no server needed)')
  .action(async () => {
    const globalOpts = program.opts();
    const { listPresence, presenceLines } = await import('@nexus-cortex/core');
    const recs = listPresence();
    if (globalOpts.json) { console.log(JSON.stringify(recs, null, 2)); return; }
    for (const l of presenceLines(recs)) console.log(l);
  });

sessions
  .command('view <id>')
  .description('View session details')
  .action(async (id) => {
    const globalOpts = program.opts();
    await viewSession(id, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

sessions
  .command('export <id>')
  .description('Export session to JSON')
  .option('-o, --output <file>', 'Output file')
  .action(async (id, options) => {
    const globalOpts = program.opts();
    await exportSession(id, {
      serverUrl: globalOpts.server,
      output: options.output,
    });
  });

sessions
  .command('resume <id>')
  .description('Resume from a checkpoint')
  .option('--checkpoint-id <id>', 'Checkpoint ID to resume from')
  .action(async (id, options) => {
    const globalOpts = program.opts();
    await resumeSession(id, {
      serverUrl: globalOpts.server,
      checkpointId: options.checkpointId,
    });
  });

sessions
  .command('checkpoints <id>')
  .description('List session checkpoints')
  .action(async (id) => {
    const globalOpts = program.opts();
    await listCheckpoints(id, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

sessions
  .command('stats <id>')
  .description('Show session statistics')
  .action(async (id) => {
    const globalOpts = program.opts();
    await sessionStats(id, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

sessions
  .command('search <query>')
  .description('Search sessions by keyword')
  .option('--limit <number>', 'Limit number of results', parseInt)
  .action(async (query, options) => {
    const globalOpts = program.opts();
    await sessionsSearch(query, {
      serverUrl: globalOpts.server,
      limit: options.limit,
      json: globalOpts.json,
    });
  });

// MCP commands
const mcp = program.command('mcp').description('MCP server management');

mcp
  .command('list')
  .description('List all MCP servers')
  .action(async () => {
    const globalOpts = program.opts();
    await listMcpServers({
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

mcp
  .command('status')
  .description('Show overall MCP status')
  .action(async () => {
    const globalOpts = program.opts();
    await mcpStatus({
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

mcp
  .command('server <name>')
  .description('Show specific MCP server details')
  .action(async (name) => {
    const globalOpts = program.opts();
    await mcpServer(name, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

mcp
  .command('tools [server]')
  .description('List MCP tools (from specific server or all)')
  .option('--all', 'Show all MCP tools across all servers')
  .action(async (server, cmdOptions) => {
    const globalOpts = program.opts();
    await mcpTools(server, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
      all: cmdOptions.all,
    });
  });

mcp
  .command('enable <name>')
  .description('Enable an MCP server')
  .action(async (name) => {
    const globalOpts = program.opts();
    await mcpEnable(name, {
      serverUrl: globalOpts.server,
    });
  });

mcp
  .command('disable <name>')
  .description('Disable an MCP server')
  .action(async (name) => {
    const globalOpts = program.opts();
    await mcpDisable(name, {
      serverUrl: globalOpts.server,
    });
  });

mcp
  .command('init')
  .description('Initialize MCP configuration for project')
  .option('--force', 'Overwrite existing configuration')
  .option('--template <name>', 'Use configuration template')
  .action(async (options) => {
    await mcpInit({
      force: options.force,
      template: options.template,
    });
  });

mcp
  .command('validate')
  .description('Validate MCP_CONFIG.md syntax')
  .option('--file <path>', 'Path to config file')
  .action(async (options) => {
    await mcpValidate({
      file: options.file,
    });
  });

mcp
  .command('edit')
  .description('Edit MCP_CONFIG.md in editor')
  .option('--file <path>', 'Path to config file')
  .option('--editor <name>', 'Editor to use')
  .action(async (options) => {
    await mcpEdit({
      file: options.file,
      editor: options.editor,
    });
  });

// Permissions commands
const permissions = program.command('permissions').description('Permission management');

permissions
  .command('mode')
  .description('Show current permission mode')
  .action(async () => {
    const globalOpts = program.opts();
    await permissionsMode({
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

permissions
  .command('set <mode>')
  .description('Set permission mode (interactive/auto/disabled)')
  .action(async (mode) => {
    const globalOpts = program.opts();
    await permissionsSet(mode as 'interactive' | 'auto' | 'disabled', {
      serverUrl: globalOpts.server,
    });
  });

permissions
  .command('auto-approve')
  .description('Toggle auto-approve actions')
  .option('--enable', 'Enable auto-approve')
  .option('--disable', 'Disable auto-approve')
  .action(async (options) => {
    const globalOpts = program.opts();
    await permissionsAutoApprove({
      serverUrl: globalOpts.server,
      enable: options.enable,
      disable: options.disable,
    });
  });

permissions
  .command('policies')
  .description('List active policies')
  .action(async () => {
    const globalOpts = program.opts();
    await permissionsPolicies({
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

permissions
  .command('tools')
  .description('List all tool permissions')
  .action(async () => {
    const globalOpts = program.opts();
    await permissionsTools({
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

permissions
  .command('grant <tool>')
  .description('Grant permission for a tool')
  .action(async (tool) => {
    const globalOpts = program.opts();
    await permissionsGrant(tool, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

permissions
  .command('revoke <tool>')
  .description('Revoke permission for a tool')
  .action(async (tool) => {
    const globalOpts = program.opts();
    await permissionsRevoke(tool, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

// 2026-11-02 secrets vault (docs/SECRETS_VAULT_PLAN.md): encrypted ~/.cortex/secrets.enc, unlocked without prompting (CORTEX_SECRETS_KEY /
// _FILE / OS keychain / owner-only key file). Headless-first: every action is a flag; values come from a masked prompt, stdin or --from-env.
program
  .command('secrets [action] [args...]')
  .description('Encrypted secrets vault: status | init | unlock | list | set NAME | get NAME | expire NAME <date|never> | delete NAME | bind NAME ENV_VAR | unbind ENV_VAR | import-env | exec [--only A,B] -- <command…>')
  .option('--stdin', 'set: read the value from stdin')
  .option('--from-env <VAR>', 'set: copy the value from this environment variable')
  .option('--provider <id>', 'set: provider id (e.g. deepseek, github)')
  .option('--type <type>', 'set: secret type (api-key, token, password, …)')
  .option('--category <c>', 'set: category')
  .option('--note <text>', 'set: a note')
  .option('--expires <date>', 'set/expire: expiry date YYYY-MM-DD, or never')
  .option('--remind <days>', 'set/expire: remind this many days before (30, 14, 7, 3, 1), or off')
  .option('--reveal', 'get: print the value')
  .option('--tool <name>', 'bind/unbind: only for this tool')
  .option('--strip', 'import-env: blank the moved keys in ~/.cortex/.env (backup kept)')
  .option('--passphrase', 'init: protect the vault with a passphrase instead of the keychain / key file')
  .option('--only <names>', 'exec: inject only these secrets (comma-separated)')
  .option('--verbose', 'exec: report how many keys were injected (to stderr)')
  .action(async (action: string | undefined, args: string[], options) => {
    const { runSecrets } = await import('./commands/secrets/index.js');
    process.exit(await runSecrets(action ?? 'status', args ?? [], { ...options, json: !!program.opts().json }));
  });

// 2026-11-15 browser session vault (vault task T3): what is stored, and how to take it back. Metadata only — a cookie value is
// never printed; the library it calls cannot return one.
program
  .command('browser-secrets [action] [args...]')
  .description('Saved browser sessions (metadata only): list [--json] | import [--browser <b[:profile]>] [site...] [--sensitive] | refresh <site> [--browser <b[:profile]>] [--sensitive] | grant <site> | clear <site> | revoke <site>')
  .option('--json', 'machine-readable output')
  .option('--session', '(refused here: a "this session" grant lives in the running agent — use /signins in the TUI)')
  .option('--browser <spec>', 'import / refresh: chrome | brave | edge | arc | chromium, optionally :<profile dir or name> (import default: chrome; refresh default: the profile the site was imported from)')
  .option('--sensitive', 'import / refresh: also take named sensitive sites (banking, email/identity, government, health, payments, passwords)')
  .action(async (action: string | undefined, args: string[], options) => {
    const { runBrowserSecrets } = await import('./commands/browser-secrets/index.js');
    process.exit(await runBrowserSecrets(action ?? 'list', args ?? [], { json: !!options.json || !!program.opts().json, session: !!options.session, browser: options.browser, sensitive: !!options.sensitive }));
  });

// Browser backend (operator 2026-11-03): hosted MCP by default; the local @nexus-cortex/browser only when chosen (install = approval).
program
  .command('browser [action] [args...]')
  .description('Which browser the harness drives: status | install [--yes] [--pdf] [--sandbox] | use <local|hosted>. Installing the local browser installs everything it needs; otherwise the hosted browser MCP is used')
  .option('-y, --yes', 'install: choose the local browser explicitly with no prompt (e.g. in an image build)')
  .option('--pdf', 'install: add the Python PDF-reading libraries (default: on for Linux, off for macOS/Windows)')
  .option('--no-pdf', 'install: leave out the PDF-reading libraries')
  .option('--sandbox', 'install: add the sandbox backend — real Chrome on a virtual display (Linux only; default on there)')
  .option('--no-sandbox', 'install: leave out the sandbox backend')
  .option('--json', 'status: machine-readable output')
  .action(async (action: string | undefined, args: string[], options: { yes?: boolean; json?: boolean; pdf?: boolean; sandbox?: boolean }) => {
    const { runBrowser } = await import('./commands/browser/index.js');
    process.exit(await runBrowser(action, args ?? [], options));
  });

// Read-only skills view (2026-12-12): what an agent's Skill tool can load, without starting an agent.
program
  .command('skills [name]')
  .alias('skill')
  .description('List the skills an agent can load (project, personal and built-in), or show where one lives — read-only, starts no agent')
  .option('--json', 'machine-readable output')
  .action(async (name: string | undefined, options: { json?: boolean }, command: Command) => {
    const { runSkills } = await import('./commands/skills/index.js');
    process.exit(runSkills(name, { json: options.json || (command.optsWithGlobals() as { json?: boolean }).json }));
  });

// Desktop surface (operator 2026-11-12): OFF by default; --virtual = a private X display; --real = the user's own screen, interactive confirm only.
program
  .command('desktop [action]')
  .description('Host-computer control (the desktop tool): status | doctor [--json] [--dialogs] | setup-permissions | install | enable [--virtual|--real] | disable. --real needs a typed confirmation in a terminal')
  .option('--virtual', 'enable: a private virtual display (Linux / containers) — never your screen')
  .option('--real', 'enable: YOUR screen, mouse and keyboard (interactive confirmation required)')
  .option('-y, --yes', 'enable --virtual without prompts (refused for --real and for setup-permissions)')
  .option('--json', 'status / doctor: machine-readable output')
  .option('--dialogs', 'doctor: only say whether a macOS permission or authentication dialog is on screen')
  .option('--targets <apps>', 'doctor / setup-permissions: also check or ask Automation for these apps (comma-separated)')
  .option('--required-only', 'setup-permissions: skip the optional Automation questions')
  .action(async (action: string | undefined, options: { virtual?: boolean; real?: boolean; yes?: boolean; json?: boolean; dialogs?: boolean; targets?: string; requiredOnly?: boolean }, command: Command) => {
    const { runDesktop } = await import('./commands/desktop/index.js');
    // the program also declares --json and gives it to the PROGRAM wherever it appears (see mergeAskOptions)
    process.exit(await runDesktop(action, { ...options, ...((command.optsWithGlobals() as { json?: boolean }).json ? { json: true } : {}) }));
  });

// Optional library / data surfaces for the AGENT (operator 2026-12-10), on the desktop pattern: OFF by default; enable = NEXUS_LIBRARIAN / NEXUS_ONTOLOGY=on.
program
  .command('librarian [action] [args...]')
  .description('Your document libraries and the agent tools for them (corpus_list, corpus_search, corpus_answer, corpus_add, …): status | list | install | enable [--auto] | disable | forget [dir]; set a library up from a folder: add <dir> [--dry-run] [--everywhere] [--id x] [--title t] [--ext .md,.txt] [--exclude a,b] [--project] [--force] | scope [<id> --everywhere|--local] | refresh [id] | remove <id> [--delete-index]; the register of the documents of a library (id, title, revision, dates): documents [<id>] [--all] [--meta key=value] [--sort field] [--csv|--json] — needs the optional @nexus-cortex/librarian package')
  .option('--json', 'machine-readable output')
  .option('--auto', 'enable: also build a library for a folder you work in, automatically and in the background (NEXUS_LIBRARIAN=auto; terminal sessions only)')
  .addHelpText('after', `
documents: one row per document of a library, from the stored index (nothing is opened): path, size, changed and, when the library has a "metadata" block, its id, title, revision, status and dates.
  cortex librarian documents handbook --sort -revised_date --csv      a library, newest revision first, for a spreadsheet
  cortex librarian documents --meta status=effective --json           only documents whose metadata matches; --all = every library
  Every option of the librarian's own command is passed through unchanged: nexus-librarian documents --help`)
  .allowUnknownOption()
  .action(async (action: string | undefined, args: string[], options: { json?: boolean; auto?: boolean }, command: Command) => {
    const { runSurface } = await import('./commands/surface/index.js');
    // the program also declares --json, and commander gives a flag like that to the program, not to the sub-command: read it from the merged options
    process.exit(await runSurface('librarian', action, { ...options, ...(command.optsWithGlobals().json ? { json: true } : {}) }, args));
  });

program
  .command('ontology [action] [args...]')
  .description('Give the agent the data tools (data_describe, data_query, data_sql, data_propose, data_proposals, data_detect, data_connect, data_approve, data_remove): status | install | enable | disable; connect a database: detect [dir] | connect --sqlite <file> | --stdb <database> [--host url] [--tables a,b] [--name x] [--project] [--dry-run] | approve <name> | remove <name> [--delete-draft] | sources; trust and review (acts of a person, not of the agent): certify <source> <kind>.<id> | uncertify <source> <kind>.<id> | proposals <source> | review <source> <id> --accept|--reject | learn <source> | replay <source> <line|id|last> — needs the optional @nexus-cortex/ontology package')
  .option('--json', 'machine-readable output')
  .allowUnknownOption()
  .action(async (action: string | undefined, args: string[], options: { json?: boolean }, command: Command) => {
    const { runSurface } = await import('./commands/surface/index.js');
    process.exit(await runSurface('ontology', action, { ...options, ...(command.optsWithGlobals().json ? { json: true } : {}) }, args));
  });

// `cortex genie <args…>` (operator 2026-12-17): a pass-through to an optional, separately licensed package that is not on the public registry.
// Answered before commander parses (see the bottom of this file): the arguments reach the package exactly as typed.
program
  .command('genie [args...]')
  .description('Turn a source document into a checked, step-by-step procedure with revisions — a pass-through to an optional, separately licensed package that is not on the public registry (arguments are passed on unchanged; without the package: what it is and how an entitled user installs it)')
  .allowUnknownOption()
  .helpOption(false)
  .action(async () => {
    const { rawGenieArgs, runGenieCommand } = await import('./commands/genie/index.js');
    process.exit(await runGenieCommand(rawGenieArgs(process.argv.slice(2)) ?? []));
  });

// One plain model answer for text on stdin (2026-12-16): for scripts and other programs. No tools, no session context.
program
  .command('complete')
  .description('One plain answer from the model for text on stdin: no tools, no session context; for scripts and other programs')
  .option('--json-in', 'stdin is a JSON object { "system"?: string, "prompt": string } instead of plain prompt text')
  .option('-m, --model <id>', 'model id (default: the model this harness uses)')
  .option('--max-tokens <n>', 'cap on the answer length in tokens')
  .option('--timeout <ms>', 'give up after this many milliseconds')
  .addHelpText('after', `
The answer is written to stdout and nothing else; errors go to stderr with a non-zero exit.

Examples:
  echo "Name three primary colours." | cortex complete
  echo '{"system":"Reply in JSON only.","prompt":"List two fruits as {\\"fruits\\":[...]}"}' | cortex complete --json-in -m deepseek-flash`)
  .action(async (options: { jsonIn?: boolean; model?: string; maxTokens?: string; timeout?: string }) => {
    const { runComplete } = await import('./commands/complete/index.js');
    const code = await runComplete(options);
    // a pipe reader must get everything before the process ends
    await new Promise<void>((r) => process.stdout.write('', () => r()));
    await new Promise<void>((r) => process.stderr.write('', () => r()));
    process.exit(code);
  });

// Ask the library (operator 2026-12-06): cited answers over a corpus via the optional @nexus-cortex/librarian package (thin wrapper).
// `--json` is ALSO a global option of this program: commander gives it to the PROGRAM wherever it appears, so the action reads the merged options (mergeAskOptions; 2026-12-12 field report: `cortex ask --json --search …` printed plain text).
program
  .command('ask <words...>')
  .description('Cited answer from your document corpora (the nexus-cortex docs, a SOP folder, …) — needs the optional @nexus-cortex/librarian package')
  .option('--search', 'passages only (no answer)')
  .option('--corpus <id>', 'limit to one corpus')
  .option('--all', 'search every registered library, built-in docs included, whatever directory you are in (the default is the libraries that cover this directory)')
  .option('-k <n>', 'how many passages', (v: string) => parseInt(v, 10))
  .option('--library', 'documents only: skip the data source even when the optional ontology package is set up')
  .option('--json', 'machine-readable output: one JSON object (answer or passages, sources, searched, notSearched)')
  .addHelpText('after', `
A library added with 'cortex librarian add <folder>' answers from inside its own folder (add --everywhere to answer from any directory); from elsewhere name it with --corpus <id> or search all of them with --all. The answer ends with which libraries were searched.
When a data source is connected, a plain question is tried against the data first (--library skips that).

Examples:
  cortex ask "how many vacation days carry over?"
  cortex ask --corpus handbook "who approves badge requests?"
  cortex ask --all "where is the lockout procedure?"
  cortex ask --search -k 5 "failover"
  cortex librarian add ~/projects/handbook        set up a library first`)
  .action(async (words: string[], options: { search?: boolean; corpus?: string; all?: boolean; k?: number; json?: boolean; library?: boolean }, command: Command) => {
    const { runAsk } = await import('./commands/ask/index.js');
    process.exit(await runAsk(words, mergeAskOptions(options, command)));
  });

// Ask your databases in plain language (operator 2026-12-10): via the optional @nexus-cortex/ontology package (thin wrapper; TUI `/data` is the same core function).
program
  .command('data <words...>')
  .description('Ask your databases in plain language — needs the optional @nexus-cortex/ontology package and a connected database (cortex ontology connect …)')
  .option('--source <name>', 'which configured data source to ask')
  .option('--choose <key=value>', 'answer an earlier "ambiguous" result (repeatable)', (v: string, prev: string[] = []) => [...prev, v])
  .option('--allow-partial', 'answer even when some words of the question are not used by any definition (the answer is marked partial and names them); without it ontology 0.2.1 and later gives no figure and says NOT ANSWERED')
  .option('--json', "print the ontology's raw JSON answer instead of the rendered text")
  .addHelpText('after', `
Examples:
  cortex data "total amount of orders by region"
  cortex data "how many orders for the west region last month"
  cortex data --source shop "average order amount"
  cortex ontology connect --sqlite ~/projects/shop/shop.db     connect a database first

Every figure shows its trust level (certified, reviewed or draft) and where it came from (tables, definitions, revision). A word the definitions lack becomes a proposal
(the agent's data_propose, or: cortex ontology learn shop); you review it: cortex ontology proposals shop, then cortex ontology review shop <id> --accept. Details: docs/library-and-data.md`)
  .action(async (words: string[], options: { source?: string; choose?: string[]; allowPartial?: boolean; json?: boolean }, command: Command) => {
    const { runData } = await import('./commands/data/index.js');
    // same program-level --json capture as `ask` (see mergeAskOptions)
    process.exit(await runData(words, { ...options, ...((command.optsWithGlobals() as { json?: boolean }).json ? { json: true } : {}) }));
  });

// Config commands
// 2026-10-17 first-run wizard: providers -> keys -> action / helper / mentor / vision / web tools -> write ~/.cortex/.env -> probe.
// Every question has a flag, so a script/container can run it headless (`--key … --yes`); anything unnamed falls back to the same
// suggestions the prompts show. `--print` shows the env lines without writing; `--json` reports machine-readable.
program
  .command('setup')
  .description('First-run setup: choose providers, enter API keys, pick the action / helper / mentor / vision models and the web-tools backend, write ~/.cortex/.env, then verify')
  .option('--provider <ids>', 'Providers to configure, comma-separated (ids or their key env var), e.g. deepseek,anthropic', (v: string) => v.split(',').map((s) => s.trim()).filter(Boolean), undefined)
  .option('--key <ENV=value>', 'Set a provider key (repeatable), e.g. --key DEEPSEEK_API_KEY=sk-...', (v: string, acc: string[]) => { acc.push(v); return acc; }, [] as string[])
  .option('--action <model>', 'Main action model id (default: suggested from the chosen providers)')
  .option('--helper <model>', 'Cheap helper model id (compaction, summaries, turn prediction)')
  .option('--mentor <model>', 'Stronger mentor model id (lift plan, EndTurn judge, exit planners)')
  .option('--vision <model|none>', 'Vision hand-off model id, or "none"')
  .option('--web <model|auto|off>', 'Web-tools backend (WEB_TOOLS_MODEL); auto/off = auto-pick from your keys')
  .option('--print', 'Print the env lines that would be written (secrets masked) and exit — no write, no probe')
  .option('--probe', 'Run the live one-request check per chosen model (default: on interactively, off for a scripted run)')
  .option('--no-probe', 'Skip the live one-request check of each chosen model')
  .option('-y, --yes', 'Write without the confirm prompt')
  .option('--secrets-to <vault|env>', 'Where API keys go: vault (default, encrypted ~/.cortex/secrets.enc) or env (plaintext ~/.cortex/.env)')
  .option('--browser <local|hosted>', 'local = install the local browser now, with everything it needs (the choice is the approval); hosted = the hosted browser MCP (default)')
  .action(async (options) => {
    const { runSetup } = await import('./commands/setup/index.js');
    const keys: Record<string, string> = {};
    for (const pair of (options.key as string[]) ?? []) {
      const eq = pair.indexOf('=');
      if (eq > 0) keys[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
    }
    process.exit(await runSetup({
      probe: options.probe,
      yes: !!options.yes,
      secretsTo: options.secretsTo === 'env' ? 'env' : 'vault',
      browser: options.browser === 'local' || options.browser === 'hosted' ? options.browser : undefined,
      providers: options.provider,
      keys,
      action: options.action,
      helper: options.helper,
      mentor: options.mentor,
      vision: options.vision,
      web: options.web,
      print: !!options.print,
      json: !!program.opts().json,
    }));
  });

const config = program.command('config').description('Configuration management');

config
  .command('init')
  .description('Create the global config file (~/.cortex/.env) you can edit by hand')
  .option('--force', 'Refresh the template (existing values are preserved)')
  .action(async (opts) => {
    await configInit({ force: opts.force });
  });

config
  .command('get [key]')
  .description('Get configuration value(s)')
  .action(async (key) => {
    const globalOpts = program.opts();
    await configGet(key, {
      json: globalOpts.json,
    });
  });

config
  .command('set <key> <value>')
  .description('Set configuration value')
  .action(async (key, value) => {
    await configSet(key, value);
  });

config
  .command('categories')
  .description('List configuration categories')
  .action(async () => {
    const globalOpts = program.opts();
    await configCategories({
      json: globalOpts.json,
    });
  });

config
  .command('category <name>')
  .description('Show category settings')
  .action(async (name) => {
    const globalOpts = program.opts();
    await configCategory(name, {
      json: globalOpts.json,
    });
  });

config
  .command('reset')
  .description('Reset all settings to benchmark-proven optimal defaults (preserves API keys)')
  .option('--include-keys', 'Also reset API keys to empty')
  .action(async (opts) => {
    await configReset({
      includeKeys: opts.includeKeys,
    });
  });

// R262 feature payload layer (GrowthBook-format rules, evaluated offline at bootstrap)
const features = program.command('features').description('Feature payload layer (R262)');

features
  .command('show')
  .description('Show the payload hash and the levers set by feature rules (with rule ids)')
  .action(async () => {
    const globalOpts = program.opts();
    await featuresShow({ json: globalOpts.json });
  });

// Auto-research keep/discard gate (recursive self-improvement decision layer)
const autoresearch = program
  .command('autoresearch')
  .description('Auto-research keep/discard decision gate (Monte-Carlo, FWER-adjusted)');

autoresearch
  .command('evaluate')
  .description('Run the keep/discard gate over recorded base/candidate runs → writes .cortex/experiments.jsonl')
  .requiredOption('--experiment-tag <tag>', 'experiment / swarm-member id')
  .requiredOption('--base <ref>', 'base harness ref (control)')
  .requiredOption('--candidate <ref>', 'candidate harness ref (under test)')
  .requiredOption('--branch <branch>', 'worktree branch the experiment runs on')
  .option('--deficiency-id <id>', 'ResearchBacklog deficiency this experiment addresses')
  .option('--benchmark-source <src>', "which benchmark lens (cortex-bench | swebench | …)")
  .option('--model-id <id>', 'restrict comparison to one model (default: all pooled)')
  .option('--n-family <n>', 'parallel experiments in the family (FWER N)', '1')
  .option('--alpha <a>', 'family-wise significance level', '0.05')
  .option('--seed <s>', 'PRNG seed for reproducible verdict')
  .option('--epsilon <e>', 'regression dead-band on the 0-100 scale')
  .option('--min-runs <n>', 'minimum runs per arm for a task to count')
  .option('--verify-holdout', 'also run the held-out gate (merge needs both)')
  .action(async (opts) => {
    const globalOpts = program.opts();
    await autoResearchEvaluate({ ...opts, json: globalOpts.json });
  });

autoresearch
  .command('fix')
  .description('Headless autonomous coding-agent edit of a worktree (Edit/Write/Bash, no approval) — edits, does NOT commit')
  .requiredOption('--cwd <path>', 'worktree to edit (the candidate checkout)')
  .option('--prompt <text>', 'fix instruction (deficiency description + repro + strategy; NO task sets)')
  .option('--prompt-file <path>', 'read the fix instruction from a file')
  .option('--model <id>', 'coding model (default: DEFAULT_MODEL_ID)')
  .option('--max-iterations <n>', 'max tool iterations')
  .action(async (opts) => {
    const globalOpts = program.opts();
    await autoResearchFix({ ...opts, json: globalOpts.json });
  });

autoresearch
  .command('judge')
  .description('LLM-as-judge qualitative gate: read a candidate diff (read-only), score it against a rubric → {approve, score, confidence, rationale}')
  .requiredOption('--base-ref <ref>', 'base git ref (the control)')
  .requiredOption('--candidate-ref <ref>', 'candidate git ref (the change under test)')
  .option('--rubric <text>', 'scoring rubric: what to reward / penalize')
  .option('--rubric-file <path>', 'read the rubric from a file')
  .option('--mission <text>', 'optional framing of what this judge is evaluating')
  .option('--cwd <path>', 'repo/worktree both refs are reachable from (default: cwd)')
  .option('--model <id>', 'judge model (default: DEFAULT_MODEL_ID)')
  .option('--max-diff-chars <n>', 'cap the diff fed to the model', '60000')
  .action(async (opts) => {
    const globalOpts = program.opts();
    await autoResearchJudge({ ...opts, json: globalOpts.json });
  });

autoresearch
  .command('experiment')
  .description('Full single experiment: build+serve base & candidate → bench both arms (train+holdout) → gate → verdict + JSONL artifact')
  .requiredOption('--experiment-tag <tag>', 'experiment / swarm-member id')
  .requiredOption('--candidate-dir <path|url>', 'checkout/worktree with the candidate fix (gets built + served); a PUBLIC http(s) git URL is shallow-cloned on demand')
  .requiredOption('--task-set <path>', 'TRAIN task-set JSON file or dir (drives keep/discard); a relative path resolves against the candidate checkout')
  .option('--base-dir <path|url>', 'base checkout (default: project root; assumed prebuilt unless --build-base); a PUBLIC http(s) git URL is shallow-cloned on demand')
  .option('--holdout-set <path>', 'HOLDOUT task-set (separate file; required for a mergeable verdict); a relative path resolves against the candidate checkout')
  .option('--branch <name>', 'branch label for the ledger record (default: candidate ref)')
  .option('--n-family <n>', 'parallel experiments this round (FWER width)', '1')
  .option('--runs <n>', 'runs per task per arm', '2')
  .option('--model <id>', 'model both arms use (default: DEFAULT_MODEL_ID)')
  .option('--temperature <n>', 'dispatch temperature recorded on both arms (effectiveness layer; else inherits CORTEX_SUBAGENT_TEMPERATURE)')
  .option('--strategy <label>', 'arm persona/strategy label recorded on both arms (effectiveness layer; else inherits CORTEX_ARM_STRATEGY)')
  .option('--deficiency-id <id>', 'ResearchBacklog deficiency this addresses')
  .option('--benchmark-source <src>', 'benchmark source label')
  .option('--base-ref <ref>', 'override base harness label (default: git short SHA of base-dir)')
  .option('--candidate-ref <ref>', 'override candidate harness label (default: git short SHA of candidate-dir)')
  .option('--build-base', 'also run npm build in base-dir (default: assume prebuilt)')
  .option('--no-build', 'skip the candidate build (config/env experiments where code is unchanged)')
  .option('--base-port <n>', 'base server port (default: auto free port)')
  .option('--candidate-port <n>', 'candidate server port (default: auto free port)')
  .option('--cortex-dir <path>', 'shared .cortex store + JSONL artifact dir (default: project root)')
  .option('--seed <s>', 'PRNG seed for reproducible verdict')
  .option('--alpha <a>', 'family-wise significance level')
  .option('--epsilon <e>', 'regression dead-band (0-100)')
  .option('--min-runs <n>', 'min runs per arm for a task to count')
  .option('--run-cmd <template>', 'NON-CORTEX target: grade a shell command per task in each arm dir ({prompt}/{case} substituted) instead of building+serving a cortex server')
  .option('--build-cmd <cmd>', 'build command run in each arm dir before benching a --run-cmd target (subject to --build-base/--no-build)')
  .option('--accept-exit <codes>', 'comma list of exit codes whose stdout is graded (default 0)', '0')
  .option('--no-interleave', 'run all base runs, then all candidate runs (default: interleaved per task in seeded random order, so provider drift hits both arms)')
  .option('--target-effect <pts>', 'run planning: the aggregate effect worth detecting, in score points (default 5)')
  .option('--power <p>', 'run planning: probability of detecting --target-effect (default 0.8)')
  .action(async (opts) => {
    const globalOpts = program.opts();
    await autoResearchExperiment({ ...opts, json: globalOpts.json });
  });

autoresearch
  .command('bench')
  .description('Run + grade a task set through the harness → writes REAL scored records to router-matrix.jsonl')
  .requiredOption('--task-set <path>', 'task-set JSON file or directory of *.json (prompt + verifier per task)')
  .requiredOption('--experiment-tag <tag>', 'experiment / swarm-member id')
  .option('--runs <n>', 'runs per task (>=2 for significance)', '2')
  .option('--split <split>', "train | holdout (holdout is the overfitting-proof verifier set)", 'train')
  .option('--model <id>', 'model to bench (default: DEFAULT_MODEL_ID)')
  .option('--temperature <n>', 'dispatch temperature recorded with each run (effectiveness layer; else inherits CORTEX_SUBAGENT_TEMPERATURE)')
  .option('--strategy <label>', 'arm persona/strategy label recorded with each run (effectiveness layer; else inherits CORTEX_ARM_STRATEGY)')
  .option('--harness-ref <ref>', 'override the auto-stamped git SHA (single-box base/candidate sim)')
  .option('--benchmark-source <src>', 'benchmark source label (default: cortex-bench)')
  .option('--server-url <url>', 'cortex server URL (default: $CORTEX_SERVER_URL or http://127.0.0.1:4000)')
  .option('--run-cmd <template>', 'NON-CORTEX target: grade a shell command per task ({prompt}/{case} substituted) instead of a cortex server — pair with numeric verifiers')
  .option('--build-cmd <cmd>', 'one-shot build, run once in --cwd before benching a --run-cmd target')
  .option('--cwd <dir>', 'working dir for --run-cmd/--build-cmd (default: project root)')
  .option('--accept-exit <codes>', 'comma list of exit codes whose stdout is graded (default 0)', '0')
  .option('--no-seed-backlog', 'do not auto-seed a deficiency for each failing task (use for candidate-worktree benches)')
  .action(async (opts) => {
    const globalOpts = program.opts();
    await autoResearchBench({ ...opts, json: globalOpts.json });
  });

autoresearch
  .command('loop')
  .description('Autonomous loop: fix → measure → keep-if-verified → advance → repeat, on an isolated loop branch')
  .requiredOption('--repo <path|url>', 'git repo to improve (worktrees are made off a dedicated loop branch; your branch is untouched); a PUBLIC http(s) git URL is shallow-cloned on demand')
  .requiredOption('--task-set <path>', 'train task-set JSON file or directory; a relative path resolves against the repo checkout')
  .option('--holdout-set <path>', 'holdout task-set — REQUIRED for verified merges (else accepts on train-only, unverified); a relative path resolves against the repo checkout')
  .option('--prompt <goal>', 'fixed improvement directive each round (default: pull the highest-priority backlog deficiency)')
  .option('--fixer-cmd <cmd>', 'run THIS in the candidate worktree as the mutation step ({prompt} substituted) instead of the LLM Fixer')
  .option('--run-cmd <template>', 'non-cortex target: grade a shell command per task (else build+serve a cortex server per arm)')
  .option('--build-cmd <cmd>', 'build command run in each candidate worktree before benching')
  .option('--accept-exit <codes>', 'comma list of exit codes whose stdout is graded (default 0)', '0')
  .option('--runs <n>', 'bench runs per task per arm', '3')
  .option('--model <id>', 'model for cortex targets / the LLM Fixer (arm 1 baseline when --width > 1)')
  .option('--temperature <n>', 'dispatch temperature passed through to each round’s experiment (effectiveness layer)')
  .option('--strategy <label>', 'arm persona/strategy label passed through to each round’s experiment (effectiveness layer; default per-arm fixer:<model> when --width > 1)')
  .option('--width <n>', 'parallel candidate arms per round — each arm gets its own worktree + Fixer model, the gate is FWER-adjusted to the family width, the best accepted arm merges', '1')
  .option('--arm-models <list>', 'comma-separated model ids rotated across arms (arm 1 keeps --model when set)')
  .option('--providers <list>', 'comma-separated providers to draw arm models from (each contributes its flagship tool-supporting model)')
  .option('--missing-provider-key-policy <policy>', 'arm whose provider key is missing: platform_fallback (run anyway — an upstream proxy may fund it) | omit (drop the arm) | redistribute (reassign to a funded model)', 'platform_fallback')
  .option('--max-rounds <n>', 'maximum rounds', '10')
  .option('--max-stale <n>', 'stop after this many consecutive non-merge rounds (default: max-rounds)')
  .option('--success-metric <taskId:threshold>', 'stop early when the candidate mean score for taskId reaches the threshold')
  .option('--base-ref <ref>', 'starting ref (default: repo HEAD)')
  .option('--branch <name>', 'loop branch name (default: autoresearch/loop-<sha>)')
  .option('--cortex-dir <path>', 'shared .cortex store + JSONL artifacts (default: repo)')
  .option('--keep-worktrees', 'do not remove rejected candidate worktrees (debugging)')
  .option('--require-judge', 'opt-in qualitative gate: an LLM judge must APPROVE each gate-accepted candidate before it merges (accept = gate ∧ judge)')
  .option('--judge-rubric <text>', 'rubric for --require-judge (default: a generic code-quality rubric)')
  .option('--judge-rubric-file <path>', 'read the judge rubric from a file')
  .option('--judge-model <id>', 'model for the judge (default: --model, else DEFAULT_MODEL_ID)')
  .option('--protect <globs>', 'comma-separated repo-relative globs no candidate may touch (verifier scripts, graders, benches) — a candidate that does is refused unbenched; the task-sets\' in-repo paths are always protected')
  .option('--editable <globs>', 'comma-separated globs: every path a candidate changes must match one (else refused unbenched)')
  .option('--no-confirm', 'skip the confirmation re-bench of each round\'s selected winner on fresh train runs (on by default)')
  .option('--confirm-mode <mode>', 'how the confirmation run is judged: pooled (default — screening + confirmation p-values combined at the gate\'s bar, fresh effect > 0) | direction (fresh effect > 0, CI low > -margin) | strict (must pass the full gate again)', 'pooled')
  .option('--confirm-loss-margin <pts>', 'direction mode: largest tolerated loss at the CI low end, in score points (default 2.5)')
  .option('--target-effect <pts>', 'run planning: the aggregate effect worth detecting, in score points (default 5) — the loop warns when underpowered')
  .option('--power <p>', 'run planning: probability of detecting --target-effect (default 0.8)')
  .option('--auto-runs', 'raise runs per arm for later rounds to what --target-effect needs (capped by --max-runs)')
  .option('--max-runs <n>', 'cap for --auto-runs', '12')
  .option('--guards <mode>', 'family regression guards: block (default) | warn | off — a candidate is blocked when one task family loses more than the margin with evidence, per step and as a running total from the round-0 base', 'block')
  .option('--guard-margin <pts>', 'per-step family loss margin, score points (default 2)')
  .option('--guard-total-margin <pts>', 'running-total family loss margin from the round-0 base, score points (default 5)')
  .option('--approaches <list>', 'approaches rotated across arms, separated by | (entries may be "slug: text"); default: a built-in list when --width > 1')
  .option('--no-approaches', 'give every arm the same prompt (no per-arm approach)')
  .action(async (opts) => {
    const globalOpts = program.opts();
    await autoResearchLoop({ ...opts, json: globalOpts.json });
  });

autoresearch
  .command('arms')
  .description('Print the arm plan (model per arm) as JSON — the loop\'s multi-provider planner, for callers outside the CLI (bench TB2_ATTEMPTS)')
  .option('--width <n>', 'number of arms / attempts', '1')
  .option('--model <id>', 'base model — leads the rotation (arm 1)')
  .option('--arm-models <list>', 'comma-separated model ids rotated across arms')
  .option('--providers <list>', 'comma-separated providers; each contributes its flagship tool-supporting model')
  .option('--strategy <label>', 'strategy label recorded per arm')
  .option('--missing-provider-key-policy <policy>', 'platform_fallback | omit | redistribute', 'platform_fallback')
  .action(async (opts) => {
    const globalOpts = program.opts();
    await autoResearchArms({ ...opts, json: opts.json ?? globalOpts.json });
  });

// ── backlog: view + manage the deficiency pool (.cortex/research-backlog.jsonl) ──
const backlog = autoresearch
  .command('backlog')
  .description('View + manage the deficiency pool (.cortex/research-backlog.jsonl) — the task board the loop pulls from');

backlog
  .command('list')
  .description('List deficiencies, prioritized (hides closed/wont_fix unless --status or --all)')
  .option('--status <s>', 'filter by status (comma list): open,triaged,in_progress,fixed,verified,closed,wont_fix,regressed')
  .option('--all', 'include closed + wont_fix')
  .option('--repo <path>', "target a specific project's pool (default: $CORTEX_ROOT or detected root)")
  .action(async (opts) => {
    const globalOpts = program.opts();
    await autoResearchBacklogList({ ...opts, json: globalOpts.json });
  });

backlog
  .command('show <id>')
  .description('Show one deficiency in full')
  .option('--repo <path>', "target a specific project's pool (default: $CORTEX_ROOT or detected root)")
  .action(async (id, opts) => {
    const globalOpts = program.opts();
    await autoResearchBacklogShow(id, { ...opts, json: globalOpts.json });
  });

backlog
  .command('next')
  .description('Show the highest-priority workable (open/triaged) deficiency — what the loop fixes next')
  .option('--repo <path>', "target a specific project's pool (default: $CORTEX_ROOT or detected root)")
  .action(async (opts) => {
    const globalOpts = program.opts();
    await autoResearchBacklogNext({ ...opts, json: globalOpts.json });
  });

backlog
  .command('resolve <id>')
  .description('Resolve a deficiency (default: mark verified). PM keep/discard for the work-swarm.')
  .option('--wont-fix <reason>', 'discard: mark wont_fix with a reason')
  .option('--close', 'mark closed (merged + done)')
  .option('--fixed <ref>', 'mark fixed (passes discovery task, not yet generalized) with a commit ref')
  .option('--round <label>', 'verified-round label when marking verified', 'manual')
  .option('--repo <path>', "target a specific project's pool (default: $CORTEX_ROOT or detected root)")
  .action(async (id, opts) => {
    const globalOpts = program.opts();
    await autoResearchBacklogResolve(id, { ...opts, json: globalOpts.json });
  });

backlog
  .command('claim <id>')
  .description('Claim a specific deficiency for a worker (work-swarm lease with TTL)')
  .option('--owner <id>', 'worker/arm/persona id holding the lease (default: cli-<pid>)')
  .option('--ttl <minutes>', 'lease minutes before the claim goes stale', '15')
  .option('--repo <path>', "target a specific project's pool (default: $CORTEX_ROOT or detected root)")
  .action(async (id, opts) => {
    const globalOpts = program.opts();
    await autoResearchBacklogClaim(id, { ...opts, json: globalOpts.json });
  });

backlog
  .command('claim-next')
  .description('Release expired leases, then claim the top UNCLAIMED workable item — the work-swarm pull')
  .option('--owner <id>', 'worker/arm/persona id holding the lease (default: cli-<pid>)')
  .option('--ttl <minutes>', 'lease minutes before the claim goes stale', '15')
  .option('--repo <path>', "target a specific project's pool (default: $CORTEX_ROOT or detected root)")
  .action(async (opts) => {
    const globalOpts = program.opts();
    await autoResearchBacklogClaimNext({ ...opts, json: globalOpts.json });
  });

backlog
  .command('release [id]')
  .description('Release a claim you hold (→ triaged). With --expired (or no id), sweep ALL expired leases.')
  .option('--owner <id>', 'only release if you hold the lease')
  .option('--expired', 'release every expired lease instead of one id')
  .option('--repo <path>', "target a specific project's pool (default: $CORTEX_ROOT or detected root)")
  .action(async (id, opts) => {
    const globalOpts = program.opts();
    await autoResearchBacklogRelease(id, { ...opts, json: globalOpts.json });
  });

autoresearch
  .command('list')
  .description('Show recorded keep/discard decisions from .cortex/experiments.jsonl')
  .option('--decision <d>', 'filter: keep | discard | pending')
  .action(async (opts) => {
    const globalOpts = program.opts();
    await autoResearchList({ decision: opts.decision, json: globalOpts.json });
  });

// Canon — the canonical agent history & memory store (docs/CANON.md).
// Verb roadmap: init (scaffold) now; sync/pull/translate graduate from
// scripts/canon/ in Phase C part 2 (CANON_CROSS_HARNESS_PLAN.md).
const canon = program
  .command('canon')
  .description('Canonical agent history & memory store — portable agent memory in a git repo you own');

canon
  .command('init [dir]')
  .description('Scaffold a canon store repository (layout, .gitattributes, verify workflow, README)')
  .option('--remote <url>', 'record this URL as the origin remote (no push)')
  .action(async (dir, opts) => {
    const globalOpts = program.opts();
    await canonInit({ dir, remote: opts.remote, json: globalOpts.json });
  });

canon
  .command('sync')
  .description('Copy changed native harness sessions into the store (secret-scrubbed), commit + push')
  .option('--store <dir>', 'canon store working clone (default: $CANON_STORE, else an existing /tmp/canon-store, else ~/.cache/nexus-canon/store)')
  .option('--dry-run', 'report what would copy; write nothing')
  .action(async (opts) => {
    const globalOpts = program.opts();
    await canonSyncCmd({ store: opts.store, dryRun: opts.dryRun, json: globalOpts.json });
  });

canon
  .command('translate')
  .description('Maintain the canonical line: /native → /canon + /projections (incremental, deterministic)')
  .option('--store <dir>', 'canon store working clone (default: $CANON_STORE, else an existing /tmp/canon-store, else ~/.cache/nexus-canon/store)')
  .option('--dry-run', 'report what would translate; write nothing')
  .action(async (opts) => {
    const globalOpts = program.opts();
    await canonTranslateCmd({ store: opts.store, dryRun: opts.dryRun, json: globalOpts.json });
  });

canon
  .command('list')
  .description('List canon sessions (uuid, size, origin harness, recovered title)')
  .option('--store <dir>', 'canon store working clone (default: $CANON_STORE, else an existing /tmp/canon-store, else ~/.cache/nexus-canon/store)')
  .option('--all', 'include sessions under 4KB')
  .option('--project <id>', 'only sessions of one project (derived project↔session map)')
  .option('--segments <session>', "one session's compaction windows (lines, time span, tokens, first prompt, summary)")
  .option('--native', 'with --segments: read the byte-exact /native copy instead of the canonical line')
  .option('--harness <h>', 'with --segments: restrict the uuid match to one harness')
  .option('--rel <path>', 'with --segments: pin the exact stored path')
  .action(async (opts) => {
    const globalOpts = program.opts();
    if (opts.segments) {
      await canonSegmentsCmd({ session: opts.segments, native: opts.native, harness: opts.harness, rel: opts.rel, store: opts.store, json: globalOpts.json });
      return;
    }
    await canonListCmd({ store: opts.store, all: opts.all, project: opts.project, json: globalOpts.json });
  });

canon
  .command('rechunk <session>')
  .description('Store an existing native session by compaction segment (written beside the old files, sha256-verified; nothing deleted)')
  .option('--store <dir>', 'canon store working clone (default: $CANON_STORE, else an existing /tmp/canon-store, else ~/.cache/nexus-canon/store)')
  .option('--dry-run', 'print the segments and the files that would be written; write nothing')
  .option('--harness <h>', 'restrict the uuid match to one harness')
  .option('--rel <path>', 'exact native path, e.g. claude-code/<dir>/<uuid>.jsonl')
  .action(async (session, opts) => {
    await canonRechunkCmd({ session, store: opts.store, dryRun: opts.dryRun, harness: opts.harness, rel: opts.rel });
  });

canon
  .command('graph')
  .description('Generate project-scoped knowledge graphs (§27l): /projects/<id>/graph.json, node-link + edge confidence')
  .option('--store <dir>', 'canon store working clone (default: $CANON_STORE, else an existing /tmp/canon-store, else ~/.cache/nexus-canon/store)')
  .option('--project <id>', 'limit to one project')
  .option('--merge-graph <path>', 'fold an external (graphify) node-link graph.json into the output')
  .option('--no-touched', 'skip the session-content scan (session→file touched edges)')
  .option('--dry-run', 'report what would build; write nothing')
  .action(async (opts) => {
    const globalOpts = program.opts();
    await canonGraphCmd({ store: opts.store, project: opts.project, mergeGraph: opts.mergeGraph, touched: opts.touched, dryRun: opts.dryRun, json: globalOpts.json });
  });

canon
  .command('artifacts')
  .description('Capture capability artifacts (skills/agents/mcp/plugins/plans/projects) into the store (§27p)')
  .option('--store <dir>', 'canon store working clone (default: $CANON_STORE, else an existing /tmp/canon-store, else ~/.cache/nexus-canon/store)')
  .option('--dry-run', 'report what would capture; write nothing')
  .action(async (opts) => {
    const globalOpts = program.opts();
    await canonArtifactsCmd({ store: opts.store, dryRun: opts.dryRun, json: globalOpts.json });
  });

canon
  .command('tools')
  .description('Observed tool inventory per harness + the cross-harness concept map (Phase E rung 1)')
  .option('--store <dir>', 'canon store working clone (default: $CANON_STORE, else an existing /tmp/canon-store, else ~/.cache/nexus-canon/store)')
  .action(async (opts) => {
    const globalOpts = program.opts();
    const { deriveToolInventory, TOOL_CONCEPTS, defaultCanonStore } = await import('@nexus-cortex/core');
    const inv = await deriveToolInventory(opts.store ?? defaultCanonStore());
    if (globalOpts.json) { console.log(JSON.stringify({ inventory: inv, concepts: TOOL_CONCEPTS }, null, 2)); return; }
    for (const [h, tools] of Object.entries(inv)) {
      const top = Object.entries(tools as Record<string, number>).sort((a, b) => b[1] - a[1]);
      console.log(`${h} (${top.length} distinct): ${top.slice(0, 12).map(([n, c]) => `${n}:${c}`).join(', ')}`);
    }
    console.log(`concepts mapped: ${Object.keys(TOOL_CONCEPTS).length} (--json for the full table)`);
  });

// Read-only verbs (2026-12-08): the session text as a searchable corpus + graph queries. None of them writes a graph or touches the store.
canon
  .command('history-docs')
  .description('Build small searchable markdown from the operator/agent text of every session in the store (incremental; what prompt-time recall indexes)')
  .option('--store <dir>', 'canon store working clone')
  .option('--out <dir>', 'output directory (default: $XDG_CACHE_HOME|~/.cache + /nexus-canon/history)')
  .option('--max-age-days <n>', 'only turns newer than this')
  .option('--budget-ms <n>', 'stop starting new sessions after this long; the next run resumes')
  .option('--quiet', 'print nothing')
  .action(async (opts) => {
    const { canonHistoryDocsCmd } = await import('@nexus-cortex/core');
    const num = (v: unknown): number | undefined => (v === undefined ? undefined : Number.isFinite(Number(v)) ? Number(v) : undefined);
    process.exitCode = await canonHistoryDocsCmd({ store: opts.store, out: opts.out, maxAgeDays: num(opts.maxAgeDays), budgetMs: num(opts.budgetMs), quiet: opts.quiet, json: program.opts().json });
  });

canon
  .command('find <terms...>')
  .description('Ranked search of the session text (operator + agent replies; never thinking or tool output), newest first')
  .option('--store <dir>', 'canon store working clone')
  .option('--session <id>', 'only this session (id or prefix)')
  .option('--harness <h>', 'only this harness')
  .option('--any', 'match ANY term instead of all')
  .option('-n, --limit <n>', 'max results', '12')
  .action(async (terms: string[], opts) => {
    const { canonFindCmd } = await import('@nexus-cortex/core');
    process.exitCode = await canonFindCmd({ store: opts.store, terms: terms.join(' '), session: opts.session, harness: opts.harness, any: opts.any, limit: Number(opts.limit) || 12, json: program.opts().json });
  });

for (const verb of ['who', 'related', 'timeline'] as const) {
  canon
    .command(`${verb} <path>`)
    .description({ who: 'Sessions that touched files matching a path substring (read-only knowledge-graph query)', related: 'Files most often touched in the same sessions as a path (read-only)', timeline: 'First/last touch and sessions per month for a path (read-only)' }[verb])
    .option('--store <dir>', 'canon store working clone')
    .option('-n, --limit <n>', 'max rows', '15')
    .action(async (p: string, opts) => {
      const core = await import('@nexus-cortex/core');
      const base = { store: opts.store, path: p, limit: Number(opts.limit) || 15, json: program.opts().json };
      process.exitCode = verb === 'who' ? core.canonWhoCmd(base) : verb === 'related' ? core.canonRelatedCmd(base) : core.canonTimelineCmd(base);
    });
}

canon
  .command('pull <session>')
  .description('Materialize a canon session into a native session dir (pull = rehydrate; branch, never clobber)')
  .option('--store <dir>', 'canon store working clone (default: $CANON_STORE, else an existing /tmp/canon-store, else ~/.cache/nexus-canon/store)')
  .option('--to <dir>', 'destination dir (default ./.cortex/sessions)')
  .option('--force', 'overwrite an existing local session file')
  .option('--target <harness>', 'harness for the tool-compatibility report (default nexus-cortex)')
  .option('--strip-signatures', 'G1: strip provider thinking signatures from the materialized copy (foreign-account replay safety); thinking → <prior_reasoning> text')
  .option('--native', 'reverse materialization: byte-exact ORIGINAL-harness files from /native (claude-code default dest: ~/.claude/projects/<slug>/ — claude --resume ready)')
  .option('--project <cwd>', 'with --native: re-home under the project slug derived from this cwd (so claude --resume run there sees it)')
  .option('--harness <h>', 'restrict the uuid match to one harness')
  .option('--rel <path>', 'pin the exact stored path when a uuid matches several copies')
  .option('--segment <n>', 'materialize ONE compaction window as <uuid>.seg-NNNN.jsonl (`canon list --segments <uuid>` lists them)')
  .action(async (session, opts) => {
    const globalOpts = program.opts();
    let segment: number | undefined;
    if (opts.segment !== undefined) {
      segment = Number(opts.segment);
      if (!Number.isInteger(segment) || segment < 0) { console.error('--segment must be a non-negative integer'); process.exitCode = 2; return; }
    }
    await canonPullCmd({ session, to: opts.to, force: opts.force, store: opts.store, target: opts.target, stripSignatures: opts.stripSignatures, native: opts.native, project: opts.project, harness: opts.harness, rel: opts.rel, segment, json: globalOpts.json });
  });

canon
  .command('watch')
  .description('Watch harness session roots and auto-sync on change (reactive canon capture for external harnesses)')
  .option('--store <dir>', 'canon store working clone (default: $CANON_STORE, else an existing /tmp/canon-store, else ~/.cache/nexus-canon/store)')
  .option('--debounce <ms>', 'debounce window before a sync fires (default 60000)', (v) => parseInt(v, 10))
  .option('--dry-run', 'refresh the local manifest only; do not commit/push')
  .action(async (opts) => {
    await canonWatchCmd({ store: opts.store, debounceMs: opts.debounce, dryRun: opts.dryRun });
  });

// Tmux terminal integration commands
const tmux = program.command('tmux').description('Tmux terminal integration');

tmux
  .command('list')
  .description('List all tmux sessions')
  .action(async () => {
    const globalOpts = program.opts();
    await tmuxList({
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

// Middleware commands
const middleware = program.command('middleware').description('Middleware system management');

middleware
  .command('list')
  .description('List all middleware systems')
  .action(async () => {
    const globalOpts = program.opts();
    await middlewareList({
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

middleware
  .command('status <name>')
  .description('Show middleware status and configuration')
  .action(async (name) => {
    const globalOpts = program.opts();
    await middlewareStatus(name, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

middleware
  .command('enable <name>')
  .description('Enable a middleware system')
  .action(async (name) => {
    const globalOpts = program.opts();
    await middlewareEnable(name, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

middleware
  .command('disable <name>')
  .description('Disable a middleware system')
  .action(async (name) => {
    const globalOpts = program.opts();
    await middlewareDisable(name, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

middleware
  .command('config <name>')
  .description('Show middleware configuration details')
  .action(async (name) => {
    const globalOpts = program.opts();
    await middlewareConfig(name, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

// Artifact commands
const artifact = program.command('artifact').description('Artifact system - Visual programming');

artifact
  .command('list')
  .description('List all artifacts')
  .option('--status <status>', 'Filter by status (running, stopped, all)')
  .option('--type <type>', 'Filter by type')
  .action(async (options) => {
    const globalOpts = program.opts();
    await artifactList({
      serverUrl: globalOpts.server,
      json: globalOpts.json,
      status: options.status,
      type: options.type,
    });
  });

artifact
  .command('stop <id>')
  .description('Stop artifact')
  .action(async (id) => {
    const globalOpts = program.opts();
    await artifactStop(id, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

artifact
  .command('restart <id>')
  .description('Restart artifact')
  .action(async (id) => {
    const globalOpts = program.opts();
    await artifactRestart(id, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

artifact
  .command('status <id>')
  .description('Show artifact status')
  .action(async (id) => {
    const globalOpts = program.opts();
    await artifactStatus(id, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

// Session compact command
sessions
  .command('compact <id>')
  .description('Manually trigger compaction')
  .action(async (id) => {
    const globalOpts = program.opts();
    await sessionCompact(id, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

// Context Management commands
const context = program.command('context').description('Context budget management');

context
  .command('status <session-id>')
  .description('Show context budget status')
  .action(async (sessionId) => {
    const globalOpts = program.opts();
    await contextStatus(sessionId, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

context
  .command('compact <session-id>')
  .description('Trigger manual compaction')
  .action(async (sessionId) => {
    const globalOpts = program.opts();
    await contextCompact(sessionId, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

context
  .command('boundaries <session-id>')
  .description('List compaction boundaries')
  .action(async (sessionId) => {
    const globalOpts = program.opts();
    await contextBoundaries(sessionId, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

context
  .command('strategy [strategy]')
  .description('Get or set context strategy')
  .action(async (strategy) => {
    const globalOpts = program.opts();
    await contextStrategy(strategy, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

context
  .command('savings')
  .description('Show token savings from compaction')
  .action(async () => {
    const globalOpts = program.opts();
    await contextSavings({
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

// Tools commands
const tools = program.command('tools').description('Tool management');

tools
  .command('install [names...]')
  .description('Install the external search tools (sgrep, rg) into ~/.cortex/bin from pinned, checksummed releases')
  .option('--force', 'Reinstall even when the pinned version is already present')
  .action(async (names: string[], options) => {
    const results = await installTools(names, { force: options.force });
    const globalOpts = program.opts();
    if (globalOpts.json) { console.log(JSON.stringify(results, null, 2)); return; }
    for (const r of results) {
      const line = r.status === 'installed' ? `[OK] ${r.tool} ${r.version} installed` : r.status === 'up-to-date' ? `[OK] ${r.tool} ${r.version} already installed` : r.status === 'unsupported' ? `[SKIP] ${r.tool}: no build for ${process.platform}-${process.arch}` : `[FAIL] ${r.tool}: ${r.error}`;
      console.log(line);
    }
    // 2026-11-14 (m2): the harness finds these itself, but YOUR shell only does if ~/.cortex/bin is on PATH — say so instead of leaving
    // `sgrep: command not found` (and sgrep's own "ripgrep is required") for the user to work out.
    const binDir = path.join((String(process.env.CORTEX_HOME ?? '').trim() || os.homedir()), '.cortex', 'bin');   // the same dir `cortex tools install` writes (CORTEX_HOME relocates it)
    if (results.some((r) => r.status === 'installed' || r.status === 'up-to-date')
        && !(process.env.PATH ?? '').split(path.delimiter).includes(binDir)) {
      const rc = process.platform === 'darwin' ? '~/.zshrc' : '~/.bashrc';
      console.log(`\nTo use them in your own shell, add ~/.cortex/bin to PATH:  echo 'export PATH="$HOME/.cortex/bin:$PATH"' >> ${rc}`);
    }
    if (results.some((r) => r.status === 'failed')) process.exitCode = 1;
  });

tools
  .command('status')
  .description('Show the external search tools pinned by this release and what is installed in ~/.cortex/bin')
  .action(async () => {
    const rows = toolsStatus();
    const globalOpts = program.opts();
    if (globalOpts.json) { console.log(JSON.stringify(rows, null, 2)); return; }
    for (const r of rows) console.log(`${r.tool.padEnd(6)} pinned ${r.pinned.padEnd(8)} installed ${(r.installed ?? '-').padEnd(8)} ${r.supported ? '' : '(no build for this platform) '}${r.path}`);
  });

tools
  .command('list')
  .description('List all available tools')
  .option('--grouped', 'Group tools by category')
  .action(async (options) => {
    const globalOpts = program.opts();
    await toolsList({
      serverUrl: globalOpts.server,
      json: globalOpts.json,
      grouped: options.grouped,
    });
  });

tools
  .command('info <name>')
  .description('Show detailed tool information')
  .action(async (name) => {
    const globalOpts = program.opts();
    await toolsInfo(name, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

// Cache commands
const cache = program.command('cache').description('Prompt cache management');

cache
  .command('metrics <session-id>')
  .description('Show cache metrics for session')
  .action(async (sessionId) => {
    const globalOpts = program.opts();
    await cacheMetrics(sessionId, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

// System Messages commands
const systemMessages = program.command('system-messages').description('System message management');

systemMessages
  .command('list')
  .description('List available system messages')
  .action(async () => {
    const globalOpts = program.opts();
    await systemMessagesList({
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

systemMessages
  .command('view <id>')
  .description('View system message content')
  .action(async (id) => {
    const globalOpts = program.opts();
    await systemMessagesView(id, {
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

systemMessages
  .command('reload')
  .description('Reload system messages from disk')
  .action(async () => {
    const globalOpts = program.opts();
    await systemMessagesReload({
      serverUrl: globalOpts.server,
      json: globalOpts.json,
    });
  });

// `ui` interactive command group moved to @nexus-cortex/tui (neoncortex / cli-full).

// Lifecycle hooks: project-file trust (docs/hooks.md). A project's .cortex/hooks.json runs only after `cortex hooks trust`.
program
  .command('hooks <op> [dir]')
  .description('Lifecycle hooks: status | trust | untrust — a project .cortex/hooks.json runs only after you trust its exact contents')
  .action(async (op: string, dir: string | undefined) => {
    const core: any = await import('@nexus-cortex/core');
    const fs = await import('node:fs');
    const project = path.resolve(dir || process.cwd());
    try {
      if (op === 'trust') {
        const r = core.trustProjectHooks(project);
        console.log(`[hooks] trusted ${r.file} (sha256 ${r.sha256.slice(0, 12)}…). Editing it later needs \`cortex hooks trust\` again.`);
      } else if (op === 'untrust') {
        console.log(core.untrustProjectHooks(project) ? `[hooks] removed trust for ${project}/.cortex/hooks.json` : `[hooks] ${project}/.cortex/hooks.json was not trusted`);
      } else if (op === 'status') {
        for (const f of core.hooksConfigPaths(project)) {
          const isUser = path.resolve(f) === path.resolve(core.cortexUserDir(), 'hooks.json');
          const state = isUser ? (fs.existsSync(f) ? 'user file (always loads)' : 'absent') : core.projectHooksTrust(f);
          console.log(`${state.padEnd(26)} ${f}`);
        }
        if (process.env.CORTEX_HOOKS === 'off') console.log('CORTEX_HOOKS=off — no hook runs in this environment');
      } else { console.error(`[hooks] unknown op "${op}" (status | trust | untrust)`); process.exit(2); }
    } catch (e: any) { console.error(`[hooks] ${e.message}`); process.exit(1); }
  });

// Package lifecycle commands
program
  .command('schedule <op> [tag]')
  .description('Durable loops/crons for the cortex agent (survive restarts): add | list | remove | enable | disable | run-due | install | uninstall')
  .option('--every <min>', 'period in minutes (add)')
  .option('--run-at-start', 'add: also run once each time a runner starts (a TUI window opens, or the machine boots for the ticker); without --every the job runs only then')
  .option('--prompt <text>', 'the prompt each run sends (add)')
  .option('--prompt-file <file>', 'read the prompt from a file (add)')
  .option('--when <command>', 'add: run only when this shell command exits 0 and prints something (e.g. a check for new work)')
  .addOption(new Option('--mail-name <addr>', 'legacy: kept for existing scripts; use --when').hideHelp())
  .addOption(new Option('--mail-only', 'legacy: kept for existing scripts; use --when').hideHelp())
  .option('--yolo', 'auto-approve tools in this job (unattended; the blacklist tier still refuses)')
  .option('--cwd <dir>', 'project directory the turn runs in (default: home)')
  .option('--session <id>', 'resume this session id (default: the server\'s current session)')
  .option('--model <id>', 'model for the turn')
  .option('--dry-run', 'run-due: list what would run')
  .action(async (op: string, tag: string | undefined, opts: Record<string, any>) => {
    try { await scheduleCli(op, tag, opts); } catch (e: any) { console.error(`[schedule] ${e.message}`); process.exit(1); }
  });

program
  .command('update')
  .description('Update the global install to the latest release — nexus-cortex plus every optional package already installed (browser, desktop)')
  .option('--browser', 'also install @nexus-cortex/browser (the local browser) and set it up')
  .option('--desktop', 'also install @nexus-cortex/desktop (the desktop tool) and turn it on (asks to confirm)')
  .action(async (opts: { browser?: boolean; desktop?: boolean }) => {
    await updateCli(opts);
  });

program
  .command('uninstall')
  .description('Remove the global install (keeps ~/.cortex config unless --purge)')
  .option('--purge', 'Also delete your config + .env keys at ~/.cortex (the encrypted secrets vault is KEPT)')
  .option('--purge-secrets', 'With --purge: delete the encrypted secrets vault (secrets.enc) and its key file too')
  .option('-y, --yes', 'Skip the confirmation prompt')
  .action(async (opts) => {
    await uninstallCli({ purge: opts.purge, purgeSecrets: opts.purgeSecrets, yes: opts.yes });
  });

// Startup update check — runs before every command except the lifecycle ones
// (so it can't deadlock update/uninstall). Behaviour is set by CORTEX_UPDATE_POLICY;
// TTL-cached and best-effort, so it's cheap and never blocks on network failure.
program.hook('preAction', async (_thisCommand, actionCommand) => {
  const name = actionCommand.name();
  if (name === 'update' || name === 'uninstall') return;
  await checkForUpdate();
  // External tools (sgrep, ripgrep) for the Bash tool's PATH — pinned releases, sha256-checked, TTL-gated, CORTEX_TOOLS_AUTO_INSTALL=off disables.
  await ensureTools();
});

// Error handling
program.exitOverride((err) => {
  if (err.code !== 'commander.version' && err.code !== 'commander.helpDisplayed') {
    console.error(chalk.red('Error:'), err.message);
    process.exit(1);
  }
  process.exit(0);
});

// `cortex genie …` never goes through commander: program-level flags (--json, --debug) would be taken from its arguments, and the update check would run first.
{
  const { rawGenieArgs, runGenieCommand } = await import('./commands/genie/index.js');
  const genieArgs = rawGenieArgs(process.argv.slice(2));
  if (genieArgs) process.exit(await runGenieCommand(genieArgs));
}

// Parse command line (async: actions and the preAction update check are async)
program.parseAsync(process.argv).catch((err) => {
  console.error(chalk.red('Error:'), err?.message || err);
  process.exit(1);
});
