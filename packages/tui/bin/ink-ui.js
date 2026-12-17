#!/usr/bin/env node

/**
 * Nexus Cortex - Ink UI Entry Point
 *
 * This launches the React/Ink-based terminal UI.
 * The UI is adapted from Gemini CLI but wired to our core orchestrator.
 *
 * L-11 (TUI_UX_BACKLOG_2026-08-16): every heavy import here is DYNAMIC and
 * happens AFTER the first paint. Measured: the @nexus-cortex/core barrel +
 * react + ink cost ~1s before anything hit the screen (the "2s blank");
 * static imports hoist, so the banner could never beat them. Only node
 * builtins may be imported statically in this file.
 */

import { fileURLToPath } from 'url';
import { dirname, join, basename } from 'path';
import { realpathSync } from 'fs';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
// Ctrl+Z is undo in the composer, never a suspend: a listener replaces the default stop action (see src/ui/noSuspend.ts; inline so it is live before any import)
try { process.on('SIGTSTP', () => {}); } catch { /* no such signal on this platform */ }

// Parse CLI arguments (pure — no imports needed)
const args = process.argv.slice(2);

function getArgValue(flag) {
  const index = args.indexOf(flag);
  if (index !== -1 && args[index + 1]) {
    return args[index + 1];
  }
  return undefined;
}

const modelId = getArgValue('--model') || getArgValue('-m');
const projectPath = getArgValue('--project') || getArgValue('-p');
const initialPrompt = getArgValue('--prompt') || getArgValue('-P');
const debug = args.includes('--debug') || args.includes('-d');
const autoApprove = args.includes('--yolo') || args.includes('-y');

// The name this process was invoked as (neoncortex, or whatever the bin link is called) — help names the binary the person typed.
const BIN = (() => {
  const b = basename(String(process.argv[1] ?? '')).replace(/\.[cm]?js$/, '');
  return b === 'ink-ui' || b === '' ? 'neoncortex' : b;
})();

// Show help. The default model is read from where it is resolved (the shared session-model resolver after the env bootstrap), never typed here.
if (args.includes('--help') || args.includes('-h')) {
  let __defaultModel = 'from DEFAULT_MODEL_ID';
  try {
    const __root = join(dirname(realpathSync(fileURLToPath(import.meta.url))), '..', '..', '..');
    (await import('@nexus-cortex/core')).bootstrapEnv(__root);
    __defaultModel = (await import('@nexus-cortex/cli/dist/themes/colors.js')).defaultModelLabel('neoncortex');
  } catch { /* unresolvable: the generic wording above */ }
  console.log(`
${BIN} - Nexus Cortex terminal UI

Usage: ${BIN} [options]

Options:
  -m, --model <id>     Model ID to use (default: ${__defaultModel})
  -p, --project <path> Project path (default: current directory)
  -P, --prompt <text>  Send an initial prompt on startup
  -d, --debug          Enable debug logging
  -y, --yolo           Start with auto-approve enabled
  -h, --help           Show this help

Keyboard Shortcuts:
  Tab          Toggle thinking display
  Shift+Tab    Toggle auto-approve (YOLO mode)
  ESC          Cancel streaming / Close dialogs
  Ctrl+C       Exit

Commands: type /help inside ${BIN} for the slash commands.
`);
  process.exit(0);
}

// FIRST PAINT — before any heavy import (L-11: chrome <150ms, then fill).
console.clear();
// The version THIS PROCESS starts on, from the one lookup `cortex --version` shares (a tiny module; no heavy import) — never blocks the first
// paint. It is left on a global so the TUI's running-vs-installed label (dist/ui/runningVersion.js) reports what this process started on.
let __versionLabel = '';
try {
  const __v = await import('@nexus-cortex/cli/dist/lifecycle/version.js');
  const __running = __v.getCurrentVersion();
  if (__running) globalThis[Symbol.for('nexus-cortex.runningVersion')] = __running;
  __versionLabel = __v.versionLabel(__running);
} catch { /* unknown version: say nothing */ }
// The plain line has no newline and is cleared (same row) just before anything else prints or Ink draws its first frame, so it never stays
// above the banner. An unbuilt tree falls back to a line that stays.
let __clearStartLine = () => {};
try { __clearStartLine = (await import('../dist/ink-ui/startLine.js')).paintStartLine(__versionLabel); }
catch { process.stdout.write(`\x1b[2m CORTEX${__versionLabel ? ` · ${__versionLabel}` : ''} — starting…\x1b[0m\n`); }
// Keys typed from now until the input box exists are kept (raw mode: no echo into the start-up screen) and put into the box. Ctrl+C quits.
try { (await import('../dist/ink-ui/earlyInput.js')).startEarlyInput(); } catch { /* an unbuilt tree: type after the box appears */ }

// Load .env: cwd first (user's project), then package root (dev/monorepo).
// dotenv's default is "first wins" — cwd values take priority.
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(realpathSync(__filename));
const PKG_ROOT = join(__dirname, '..', '..', '..');

// Anchor the install root so .cortex/ config (agents, MCP, etc.) is discoverable
// regardless of the cwd the user launches from. Honors a pre-set CORTEX_ROOT.
// 2026-11-13 (operator: hosted fuzzycortex reported "no .cortex/orient script"): PKG_ROOT is the monorepo root in a checkout, but in an
// npm install it is .../node_modules — no .cortex there, so the orient script, builtin agents and skills never resolved for TUI users.
// Prefer a PKG_ROOT that holds .cortex; else the @nexus-cortex/cli package (the one that ships the scaffold); else PKG_ROOT.
function __resolveCortexRoot(pkgRoot) {
  try { if (existsSync(join(pkgRoot, '.cortex'))) return pkgRoot; } catch { /* fall through */ }
  try {
    const cli = dirname(createRequire(import.meta.url).resolve('@nexus-cortex/cli/package.json'));
    if (existsSync(join(cli, '.cortex'))) return cli;
  } catch { /* cli not installed alongside */ }
  return pkgRoot;
}
process.env.CORTEX_ROOT = process.env.CORTEX_ROOT || __resolveCortexRoot(PKG_ROOT);

// Heavy imports — sequential top-level await keeps the original init order
// (env bootstrap before anything reads process.env-derived config).
const { bootstrapEnv, onboardingLines, shouldShowOnboarding, markOnboardingShown } =
  await import('@nexus-cortex/core');

// Canonical .env bootstrap (one implementation in @nexus-cortex/core).
bootstrapEnv(PKG_ROOT);

const React = (await import('react')).default;
const { render } = await import('ink');
const { CortexApp } = await import('../dist/ink-ui/CortexApp.js');
const { tuiRenderOptions } = await import('../dist/ink-ui/renderOptions.js');

__clearStartLine();   // before onboarding prints and before Ink's first frame (one spinner row takes this row)

// L-05 first-run onboarding: one-time orientation block, printed above the
// Ink root (content + key hints are core-owned — TUI_KEYMAP truth table).
if (shouldShowOnboarding()) {
  console.log('');
  for (const line of onboardingLines('ink-app')) {
    console.log(line ? `  \x1b[2m${line}\x1b[0m` : '');
  }
  console.log('');
  markOnboardingShown();
}

// Render the app
// Every Ink frame is one synchronized-output write on a terminal (ignored where the mode is unknown; never on a pipe).
const { installSyncOutput } = await import('../dist/ui/syncOutput.js');
installSyncOutput();
const { waitUntilExit } = render(
  React.createElement(CortexApp, {
    modelId,
    debug,
    projectPath,
    autoApprove,
    initialPrompt: initialPrompt || undefined,
  }),
  // R265: changed-lines-only redraw + a 20 fps throttle (levers CORTEX_TUI_INCREMENTAL_RENDER / CORTEX_TUI_MAX_FPS)
  tuiRenderOptions()
);

// Wait for exit
waitUntilExit().then(() => {
  console.log('');
  console.log('Goodbye!');
  process.exit(0);
}).catch((error) => {
  console.error('Error:', error);
  process.exit(1);
});
