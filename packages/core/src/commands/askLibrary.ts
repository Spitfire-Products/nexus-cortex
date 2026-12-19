/**
 * askLibrary — the ONE implementation behind `cortex ask <question>` (packages/cli) and the TUI `/ask <question>` (neoncortex + fuzzycortex).
 *
 * It finds the `nexus-librarian` binary of the OPTIONAL, separately licensed @nexus-cortex/librarian package, runs it ASYNCHRONOUSLY with an
 * argv ARRAY (the question is untrusted text — never a shell string), CAPTURES its output (a child must never write straight into an Ink
 * screen) under a timeout and an output cap, and returns `{ ok, text, exitCode }`. Core never imports the librarian package: it only spawns
 * its binary. The callers decide how to show the text (stdout for the CLI, a transcript info/error item in a TUI).
 *
 * Nothing here reaches a model provider: a `/ask` line is handled by the UI before the conversation is touched.
 */
import { localLibrarianPackageDir } from '../config/localLibrarian.js';
import { findOnPath, runOptionalBinary, ASK_TIMEOUT_MS, ASK_MAX_OUTPUT_BYTES, ASK_EXIT_USAGE, ASK_EXIT_TIMEOUT, ASK_EXIT_SPAWN_FAILED, sanitizeForTerminal, isSafeForWindowsShell, type AskResult, type AskRunOptions } from './runOptionalBinary.js';

// The generic runner (find binary, async argv-array spawn in its own process group, timeout, output cap, sanitising, never throws) lives in
// runOptionalBinary.ts and is shared with askData; these are re-exported so existing imports of askLibrary.js keep working.
export { findOnPath, sanitizeForTerminal, isSafeForWindowsShell, ASK_TIMEOUT_MS, ASK_MAX_OUTPUT_BYTES, ASK_EXIT_USAGE, ASK_EXIT_TIMEOUT, ASK_EXIT_SPAWN_FAILED };
export type { AskResult, AskRunOptions };

export const LIBRARIAN_BIN = 'nexus-librarian';
export const LIBRARIAN_NOT_INSTALLED = 'The librarian package is not installed. Install it with: npm install -g @nexus-cortex/librarian  (then point it at a folder of documents: cortex librarian add <folder>, or ask the agent to)';
/** The package IS installed (it resolves beside nexus-cortex) but its command is not on PATH: say that, not "not installed", and how to fix it. */
export const LIBRARIAN_NO_COMMAND = 'The librarian package is installed, but its command (nexus-librarian) is not on your PATH, so this command cannot run it. Add npm\'s global bin directory to your PATH (the "bin" folder under the output of: npm prefix -g; on Windows, that folder itself), or install the package globally with: cortex librarian install';
export const ASK_USAGE = 'usage: /ask [--search] [--all | --corpus <id>] [-k <n>] <question>';

export interface AskRequest {
  question: string;
  search?: boolean;
  corpus?: string;
  /** search every registered library, whatever the directory (the librarian's --all) */
  all?: boolean;
  k?: number;
  json?: boolean;
}

/** Is the optional librarian package's binary on PATH? (sync, no child process) */
export function librarianAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return findOnPath(LIBRARIAN_BIN, env) !== null;
}

/** The argv handed to `nexus-librarian` — the question is ONE element, exactly as typed. */
export function buildLibrarianArgs(req: AskRequest): string[] {
  const args = [req.search ? 'search' : 'ask', req.question];
  if (req.corpus) args.push('--corpus', req.corpus);
  if (req.all) args.push('--all');
  if (req.k) args.push('-k', String(req.k));
  if (req.json) args.push('--json');
  return args;
}

export interface ParsedAskInput extends AskRequest {
  /** Set when the flags were malformed (message ready to show). */
  error?: string;
}

/**
 * Parse the text after `/ask`: the simple flags (`--search`, `--all`, `--corpus <id>` / `--corpus=<id>`, `-k <n>` / `-k=<n>`) are taken only while they
 * lead the line; everything from the first other token on is the question, verbatim (quotes, `$(…)`, backticks, `;` untouched).
 */
export function parseAskInput(text: string): ParsedAskInput {
  let rest = text.trim();
  const out: ParsedAskInput = { question: '' };
  for (;;) {
    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^--search(?:\s+|$)/))) { out.search = true; rest = rest.slice(m[0].length); continue; }
    if ((m = rest.match(/^--all(?:\s+|$)/))) { out.all = true; rest = rest.slice(m[0].length); continue; }
    if ((m = rest.match(/^--corpus(?:=|\s+)(\S+)(?:\s+|$)/))) { out.corpus = m[1]!; rest = rest.slice(m[0].length); continue; }
    if ((m = rest.match(/^-k(?:=|\s+)(\S+)(?:\s+|$)/))) {
      const n = Number(m[1]);
      if (!/^\d+$/.test(m[1]!) || n < 1) return { ...out, question: '', error: `-k expects a positive number, got "${m[1]}"` };
      out.k = n; rest = rest.slice(m[0].length); continue;
    }
    break;
  }
  out.question = rest.trim();
  return out;
}

/**
 * What to say when the librarian binary cannot be run: "not installed" only when the package is not there either; a package that resolves with no
 * command on PATH gets its own, accurate text. ONE helper for every surface that runs the binary (ask, search, setup verbs).
 */
export function librarianMissingText(packageDir: () => string | null = localLibrarianPackageDir): string {
  return packageDir() ? LIBRARIAN_NO_COMMAND : LIBRARIAN_NOT_INSTALLED;
}

/** Run `nexus-librarian ask|search …`; never throws. */
export async function askLibrary(req: AskRequest, opts: AskRunOptions = {}): Promise<AskResult> {
  const question = req.question.trim();
  if (!question) return { ok: false, text: opts.usage ?? ASK_USAGE, exitCode: ASK_EXIT_USAGE };
  const { packageDir, ...run } = opts;
  const r = await runOptionalBinary({ bin: LIBRARIAN_BIN, args: buildLibrarianArgs({ ...req, question }), notInstalledText: librarianMissingText(packageDir) }, run);
  return { ok: r.ok, text: r.text, exitCode: r.exitCode };
}

/** `/ask <text>` as typed in a TUI: parse the flags + question, then run. Usage / bad flags / not installed all come back as `ok:false` text. */
export function askLibraryFromText(text: string, opts: AskRunOptions = {}): Promise<AskResult> {
  const parsed = parseAskInput(text);
  if (parsed.error) return Promise.resolve({ ok: false, text: `${parsed.error}\n${opts.usage ?? ASK_USAGE}`, exitCode: ASK_EXIT_USAGE });
  return askLibrary(parsed, opts);
}
