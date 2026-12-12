/**
 * `cortex ask` option merging, kept in its own small module so it can be tested with a real commander program.
 *
 * `--json` is ALSO a global option of the cortex program ("Output JSON format"). Commander gives an option that the program defines to the PROGRAM wherever it appears on the
 * line, so `cortex ask --json --search …` left the ask command's own `options.json` undefined and printed plain text (field report 2026-12-12). The ask action in src/index.ts
 * therefore reads the merged options (`optsWithGlobals`), the same way the librarian / ontology surface commands do.
 */
import type { Command } from 'commander';

export interface AskCliOptions { search?: boolean; corpus?: string; all?: boolean; k?: number; json?: boolean; library?: boolean }

/** The options the ask command was really given: its own plus the program-level --json. */
export function mergeAskOptions(own: AskCliOptions, command: Pick<Command, 'optsWithGlobals'>): AskCliOptions {
  const g = command.optsWithGlobals() as { json?: boolean };
  return { ...own, ...(g.json ? { json: true } : {}) };
}
