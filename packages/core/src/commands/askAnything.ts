/**
 * askAnything — the ONE `/ask` entry point for documents AND data (neoncortex + fuzzycortex `/ask`, `cortex ask`).
 *
 * Routing (spec: docs/ONTOLOGY_PACKAGE_SPEC.md "Relation to librarian"):
 *   - an explicit librarian option (`--search`, `--all`, `--corpus`, `-k`), `libraryOnly` or JSON output  -> the librarian only;
 *   - else, when the ontology binary is on PATH AND an ontology config file exists               -> `askData` first (short timeout);
 *       status ok | ambiguous | refused -> that answer, labelled `[data]` (ambiguous carries a one-line way out to the documents);
 *       unanswerable, an unreadable data source (refused + source_error), not JSON, timeout, any failure -> the librarian, labelled `[library]`
 *       (if the librarian is not installed either, an `unanswerable` answer is still shown — its reason beats "not installed");
 *   - else                                                                                       -> the librarian exactly as `askLibraryFromText`
 *       (no label, the very same result object: with the ontology absent `/ask` is unchanged).
 * `/data` (askDataFromText) never comes through here and never falls back.
 * Core never imports either package; it only spawns their binaries. Nothing here reaches a model provider.
 */
import { askLibrary, askLibraryFromText, parseAskInput, LIBRARIAN_NOT_INSTALLED, LIBRARIAN_NO_COMMAND, type AskRequest } from './askLibrary.js';
import { askData, ontologyConfigured, ONTOLOGY_BIN, type DataStatus } from './askData.js';
import { findOnPath, type AskResult, type AskRunOptions } from './runOptionalBinary.js';

/** The data attempt inside routing is shorter than a normal run so a slow database cannot make `/ask` feel dead. */
export const DATA_ROUTE_TIMEOUT_MS = 20_000;

export interface AskAnythingOptions extends AskRunOptions {
  /** Timeout of the data attempt only (default 20 000 ms). `timeoutMs` still applies to the librarian. */
  dataTimeoutMs?: number;
  /** Injectable for tests: where `nexus-ontology` lives or null. Default: search PATH. (`resolveBinary` stays the librarian's.) */
  resolveOntologyBinary?: () => string | null;
  /** Injectable for tests: is an ontology config file present? Default: the package's three locations. */
  ontologyConfigured?: () => boolean;
  /** Skip the data attempt (`cortex ask --library`). */
  libraryOnly?: boolean;
}

export interface AskAnythingResult extends AskResult {
  /** Present only when a data attempt was made: which side produced `text`. */
  source?: 'data' | 'library';
  /** The ontology status when `source` is 'data'. */
  status?: DataStatus;
}

const DATA_ANSWERS: readonly DataStatus[] = ['ok', 'ambiguous', 'refused'];
/** Shown under an `ambiguous` data answer reached through `/ask`. */
export const DOCS_HINT = 'Not a data question? Add --search before the question to search your documents instead.';

/** Route an already-parsed request (the CLI has its options parsed by commander). `req.error` is not used here: `askAnything` handles bad flags. */
export async function askAnythingRequest(req: AskRequest, opts: AskAnythingOptions = {}): Promise<AskAnythingResult> {
  const { dataTimeoutMs, resolveOntologyBinary, ontologyConfigured: configured, libraryOnly, ...runOpts } = opts;
  const question = req.question.trim();
  const explicitLibrary = !!(req.search || req.corpus || req.all || req.k || req.json);
  if (!question || explicitLibrary || libraryOnly) return askLibrary(req, runOpts);

  const env = runOpts.env ?? process.env;
  const dataBin = (resolveOntologyBinary ?? (() => findOnPath(ONTOLOGY_BIN, env)))();
  if (!dataBin || !(configured ?? (() => ontologyConfigured(env)))()) return askLibrary(req, runOpts);

  const data = await askData({ question }, { ...runOpts, timeoutMs: dataTimeoutMs ?? DATA_ROUTE_TIMEOUT_MS, resolveBinary: () => dataBin });
  // A data source that cannot be READ (`refused` + reason source_error: database down, bad credentials) says nothing about the question, so it
  // must not block a documents question — fall through to the library like any other failure. Real refusals (a write attempt, an excluded
  // column, a rejected plan) mean the question WAS understood as a data question and stay final.
  const sourceDown = data.status === 'refused' && data.reason === 'source_error';
  if (data.status && DATA_ANSWERS.includes(data.status) && !sourceDown) {
    // `ambiguous` only proves that a word matched the data vocabulary; say how to reach the documents instead.
    const hint = data.status === 'ambiguous' ? `\n\n${DOCS_HINT}` : '';
    return { ok: data.ok, text: `[data]\n${data.text}${hint}`, exitCode: data.exitCode, source: 'data', status: data.status };
  }

  const lib = await askLibrary(req, runOpts);
  if (data.status === 'unanswerable' && !lib.ok && (lib.text === LIBRARIAN_NOT_INSTALLED || lib.text === LIBRARIAN_NO_COMMAND)) {
    return { ok: false, text: `[data]\n${data.text}`, exitCode: data.exitCode, source: 'data', status: 'unanswerable' };
  }
  return { ...lib, text: `[library]\n${lib.text}`, source: 'library' };
}

/** `/ask <text>` as typed: the librarian's leading flags are parsed, then the line is routed (see the file header). */
export function askAnything(text: string, opts: AskAnythingOptions = {}): Promise<AskAnythingResult> {
  const parsed = parseAskInput(text);
  // Bad flags (-k) are librarian flags: same message as `askLibraryFromText`.
  if (parsed.error) return askLibraryFromText(text, opts);
  return askAnythingRequest(parsed, opts);
}
