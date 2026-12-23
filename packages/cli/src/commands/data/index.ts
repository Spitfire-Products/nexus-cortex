/**
 * `cortex data <question>` — ask your databases in plain language. THIN WRAPPER: the work lives in the optional, separately licensed
 * @nexus-cortex/ontology package (AGPL-3.0-only OR commercial); core never imports it. The shared implementation — find the `nexus-ontology`
 * binary, spawn it with an argv array, capture + parse its JSON, render the answer — is `askData` in @nexus-cortex/core (commands/askData.ts).
 * This command prints the rendered text to stdout (the child's raw JSON with --json; stderr on a failure) and returns the exit code
 * (0 = answered, 1 = ambiguous / unanswerable / refused, 2 = not installed / bad usage). The TUI `/data` calls the SAME core function.
 */
import { askData, ontologyAvailable as coreOntologyAvailable, type AskRunOptions } from '@nexus-cortex/core';

/** No render loop to protect and a human at a terminal: a longer leash than the TUI's 60 s (a first query on a large database can be slow). */
const CLI_LIMITS: AskRunOptions = { timeoutMs: 5 * 60_000, maxBytes: 5 * 1024 * 1024, usage: 'usage: cortex data [--source <name>] [--choose key=value] <question>' };

export function ontologyAvailable(): boolean {
  return coreOntologyAvailable();
}

/** Run `nexus-ontology ask …` with the user's words. Returns the process exit code. */
export async function runData(words: string[], opts: { source?: string; choose?: string[]; allowPartial?: boolean; json?: boolean } = {}): Promise<number> {
  const r = await askData({ question: words.join(' '), ...opts }, CLI_LIMITS);
  // An ambiguous / unanswerable / refused answer is an answer (stdout, exit 1), not an error.
  if (r.ok || r.status) { if (r.text) console.log(r.text); } else console.error(r.text);
  return r.exitCode;
}
