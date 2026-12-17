/**
 * `cortex genie <args…>` — thin wrapper over core's runGenie (commands/genieSurface.ts): a pass-through to an optional, separately licensed package.
 *
 * Commander gives program-level flags (--json, --debug, --server) to the PROGRAM wherever they appear, so a sub-command's own arguments cannot be
 * trusted to arrive unchanged. This command is therefore answered BEFORE commander parses anything: `rawGenieArgs` finds `genie` as the first
 * positional word and returns everything after it exactly as typed. (The commander registration in src/index.ts exists for `--help` listings and the
 * bin's routing list; its action is the same pass-through.)
 */
import { runGenie } from '@nexus-cortex/core';

/** The program-level options that take a value (bin/first-positional.js GLOBAL_VALUE_OPTIONS): their value is not the subcommand. */
const GLOBAL_VALUE_OPTIONS = new Set(['--server']);

/**
 * `argv` is process.argv.slice(2). When the first positional word is `genie`, returns every argument after it, untouched (flags included);
 * otherwise null. Program-level flags typed BEFORE the word (`cortex --debug genie …`) are skipped, not passed on.
 */
export function rawGenieArgs(argv: readonly string[]): string[] | null {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (GLOBAL_VALUE_OPTIONS.has(a)) { i++; continue; }
    if (a.startsWith('-')) continue;
    return a === 'genie' ? argv.slice(i + 1) : null;
  }
  return null;
}

/** Run it and return the exit code (a TTY-attached child, so nothing is captured). */
export function runGenieCommand(args: readonly string[]): Promise<number> {
  return runGenie(args);
}
