/**
 * `cortex ask <question>` — cited answers over your document corpora (the nexus-cortex docs, a company SOP folder, …) and, when the optional
 * ontology package and its config are present, plain-language answers over your databases. THIN WRAPPER: the work lives in the optional,
 * separately licensed @nexus-cortex/librarian and @nexus-cortex/ontology packages (AGPL-3.0-only OR commercial); core never imports them.
 * The shared implementation — routing, finding the binaries, spawning them with an argv array, capturing the output under a timeout and a size
 * cap — is `askAnythingRequest` in @nexus-cortex/core (commands/askAnything.ts, which uses askLibrary / askData). This command only prints the
 * captured text to stdout (stderr on failure) and returns the exit code. The TUI `/ask` (neoncortex CortexApp.tsx, fuzzycortex
 * commands/chat/interactive.ts) calls the SAME core function and shows the text as a transcript item instead.
 */
import { askAnythingRequest, librarianAvailable as coreLibrarianAvailable, type AskRunOptions } from '@nexus-cortex/core';

/** The CLI has no render loop to protect and a human waiting on a local model: a longer leash and a bigger cap than the TUI's 60 s / 200 KB. */
const CLI_LIMITS: AskRunOptions = { timeoutMs: 5 * 60_000, maxBytes: 5 * 1024 * 1024, usage: 'usage: cortex ask <question>   (--search for passages only, --all for every library, --corpus <id> for one)' };

export function librarianAvailable(): boolean {
  return coreLibrarianAvailable();
}

/** Run `cortex ask`: `nexus-ontology` first when it is set up, else `nexus-librarian ask|search …`, with the user's words. Returns the process exit code (2 = not installed / command not on PATH / bad usage). `run` is a test seam (where the binaries and the package resolve from). */
export async function runAsk(words: string[], opts: { search?: boolean; corpus?: string; all?: boolean; k?: number; json?: boolean; library?: boolean } = {}, run: AskRunOptions = {}): Promise<number> {
  const { library, ...req } = opts;
  // --library / --search / --corpus / -k / --json = the librarian only; otherwise a data source (when set up) is tried first, see core askAnything.
  const r = await askAnythingRequest({ question: words.join(' '), ...req }, { ...CLI_LIMITS, ...run, ...(library ? { libraryOnly: true } : {}) });
  // A data answer that is ambiguous / unanswerable / refused is an answer (stdout, exit 1), not an error. A data source that could not be read has no status: stderr.
  if (r.ok || (r.source === 'data' && r.status)) { if (r.text) console.log(r.text); } else console.error(r.text);
  return r.exitCode;
}
