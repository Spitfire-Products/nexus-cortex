/**
 * Positional-argument scan for bin/cortex.js (kept as a plain .js module beside the bin so it runs without a build).
 *
 * The bin decides "subcommand or chat prompt" from the first non-dash argument. A program-level option that takes a value
 * (`--server <url>`, src/index.ts: the only global option with an argument; --debug, --json and --no-color are boolean)
 * must not have its VALUE mistaken for that argument: `cortex --server http://x models list` is the `models` subcommand.
 * The `--opt=value` form is a single dash-prefixed token and is skipped like any flag.
 *
 * Only program-level options belong here. Flags the bin parses itself (-m/--model, --resume, --timeout, …) keep their old
 * handling so routing and the nested-agent guard are unchanged for them.
 */
export const GLOBAL_VALUE_OPTIONS = new Set(['--server']);

/** The non-flag arguments of `args`, with the values of GLOBAL_VALUE_OPTIONS removed. */
export function positionalArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (GLOBAL_VALUE_OPTIONS.has(a)) { i++; continue; } // `--opt value`: drop the value too
    if (a.startsWith('-')) continue;                    // other flags and `--opt=value`
    out.push(a);
  }
  return out;
}

/** The first positional argument (the subcommand candidate), or undefined. */
export function firstPositional(args) {
  return positionalArgs(args)[0];
}
